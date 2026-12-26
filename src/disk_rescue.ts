import { DISK_FORMATS, DiskSystemType } from './types.js';
import { CasParser } from './cas_parser.js';

/** A FAT12 lemez felépítése (a BPB-ből vagy szabványos formátumból) */
export interface FatGeometry {
  bytesPerSector: number;
  sectorsPerCluster: number;
  reservedSectors: number;
  numFATs: number;
  rootEntries: number;
  totalSectors: number;
  mediaDescriptor: number;
  sectorsPerFAT: number;
  sectorsPerTrack: number;
  heads: number;
  /** false: a boot szektor sérült, a geometria a lemez tartalmából lett kikövetkeztetve */
  fromBpb: boolean;
}

/**
 * ok: hiánytalan | suspect: olvasható, de nem biztos, hogy hibátlan
 * partial: hiányzó / pótolt részekkel | deleted: törölt fájl
 * lost: gazdátlan adat, neve elveszett
 */
export type RescueStatus = 'ok' | 'suspect' | 'partial' | 'deleted' | 'lost';

export interface RescueIssue {
  severity: 'info' | 'warning' | 'error';
  message: string;
}

export interface RescuedFile {
  /** Könyvtár a lemezen, '/' elválasztóval, gyökér esetén üres */
  dir: string;
  user: number;
  name: string;
  ext: string;
  attr: number;
  timeVal: number;
  dateVal: number;
  bytes: Uint8Array;
  status: RescueStatus;
  notes: string[];
}

export interface RescuedDirectory {
  path: string;
  attr: number;
  timeVal: number;
  dateVal: number;
}

export interface RescueReport {
  system: DiskSystemType;
  issues: RescueIssue[];
  files: RescuedFile[];
  directories: RescuedDirectory[];
  volumeLabel: string;
}

const LOST_DIR = 'TALALT';
const MISSING_FILL = 0x00;

// --- Közös segédfüggvények ---

function rescueIsConstant(data: Uint8Array): boolean {
  for (let i = 1; i < data.length; i++) {
    if (data[i] !== data[0]) return false;
  }
  return true;
}

function rescueIsNameChar(c: number): boolean {
  return c >= 0x20 && c !== 0x7F && !'"*+,/:;<=>?[\\]|'.includes(String.fromCharCode(c));
}

/** 8+3 név ellenőrzése: érvényes karakterek, és szóköz után már csak szóköz állhat */
function rescueIsValidName(raw: Uint8Array, off: number, mask: number, allowLower: boolean): boolean {
  for (const [from, len] of [[0, 8], [8, 3]]) {
    let ended = false;
    for (let i = 0; i < len; i++) {
      const c = raw[off + from + i] & mask;
      if (c === 0x20) {
        if (from === 0 && i === 0) return false;
        ended = true;
      } else {
        if (ended || c === 0x2E || !rescueIsNameChar(c)) return false;
        if (!allowLower && c >= 0x61 && c <= 0x7A) return false;
      }
    }
  }
  return true;
}

function rescueReadName(raw: Uint8Array, off: number, len: number, mask: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(raw[off + i] & mask);
  return s.trim();
}

function rescueFullName(name: string, ext: string): string {
  return ext ? `${name}.${ext}` : name;
}

/** Számtartomány-lista rövid szöveges alakja, pl. "12–15, 20" */
function rescueRanges(list: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < list.length;) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j] + 1) j++;
    out.push(i === j ? `${list[i]}` : `${list[i]}–${list[j]}`);
    i = j + 1;
  }
  return out.length > 12 ? `${out.slice(0, 12).join(', ')} …` : out.join(', ');
}

/** Az UPM katalógus élő bejegyzései közül hány értelmes, illetve hány hibás */
function rescueUpmDirectoryQuality(bytes: Uint8Array): { valid: number; bad: number } {
  let valid = 0;
  let bad = 0;
  const dirStart = 4 * 9 * 512;
  for (let i = 0; i < 128; i++) {
    const off = dirStart + i * 32;
    if (off + 32 > bytes.length) break;
    if (bytes[off] === 0xE5) continue;
    if (bytes[off] <= 15 && rescueIsValidName(bytes, off + 1, 0x7F, false) &&
        bytes[off + 12] < 32 && bytes[off + 15] <= 128) valid++;
    else bad++;
  }
  return { valid, bad };
}

// --- FAT12 felismerés ---

function fatIsValidDirEntry(buf: Uint8Array, off: number, geo: FatGeometry): boolean {
  const attr = buf[off + 11];
  if ((attr & 0xC0) !== 0 || attr === 0x0F) return false;
  if ((attr & 0x18) === 0x18) return false;
  const cluster = buf[off + 26] | (buf[off + 27] << 8);
  const size = (buf[off + 28] | (buf[off + 29] << 8) | (buf[off + 30] << 16) | (buf[off + 31] << 24)) >>> 0;
  if ((attr & 0x08) !== 0) {
    if (cluster !== 0 || size !== 0) return false;
    for (let i = 0; i < 11; i++) if (buf[off + i] < 0x20) return false;
    return true;
  }
  if (!rescueIsValidName(buf, off, 0xFF, true)) return false;
  if (cluster === 1 || cluster >= fatClusterLimit(geo)) return false;
  if ((attr & 0x10) !== 0) return cluster >= 2;
  if (size > geo.totalSectors * geo.bytesPerSector) return false;
  return cluster !== 0 || size === 0;
}

/** Az első érvénytelen klaszterszám */
function fatClusterLimit(geo: FatGeometry): number {
  const system = geo.reservedSectors + geo.numFATs * geo.sectorsPerFAT +
    Math.ceil(geo.rootEntries * 32 / geo.bytesPerSector);
  const byDisk = Math.floor((geo.totalSectors - system) / geo.sectorsPerCluster) + 2;
  return Math.min(byDisk, Math.floor(geo.sectorsPerFAT * geo.bytesPerSector * 2 / 3));
}

function fatReadBpb(bytes: Uint8Array): FatGeometry | null {
  if (bytes.length < 512) return null;
  const u16 = (o: number) => bytes[o] | (bytes[o + 1] << 8);
  const geo: FatGeometry = {
    bytesPerSector: u16(11),
    sectorsPerCluster: bytes[13],
    reservedSectors: u16(14),
    numFATs: bytes[16],
    rootEntries: u16(17),
    totalSectors: u16(19),
    mediaDescriptor: bytes[21],
    sectorsPerFAT: u16(22),
    sectorsPerTrack: u16(24),
    heads: u16(26),
    fromBpb: true
  };
  if (geo.bytesPerSector !== 512) return null;
  if (![1, 2, 4].includes(geo.sectorsPerCluster)) return null;
  if (geo.reservedSectors < 1 || geo.reservedSectors > 32) return null;
  if (geo.numFATs !== 1 && geo.numFATs !== 2) return null;
  if (geo.rootEntries < 16 || geo.rootEntries > 512) return null;
  if (geo.totalSectors < 320 || geo.totalSectors > 5760) return null;
  if (geo.mediaDescriptor < 0xF0) return null;
  if (geo.sectorsPerFAT < 1 || geo.sectorsPerFAT > 12) return null;
  if (geo.sectorsPerTrack < 1 || geo.sectorsPerTrack > 36) geo.sectorsPerTrack = 9;
  if (geo.heads < 1 || geo.heads > 2) geo.heads = 2;
  return geo;
}

function fatStandardGeometry(totalSectors: number): FatGeometry {
  const big = totalSectors > 720;
  return {
    bytesPerSector: 512,
    sectorsPerCluster: 2,
    reservedSectors: 1,
    numFATs: 2,
    rootEntries: 112,
    totalSectors,
    mediaDescriptor: big ? 0xF9 : 0xF8,
    sectorsPerFAT: big ? 3 : 2,
    sectorsPerTrack: 9,
    heads: 2,
    fromBpb: false
  };
}

/**
 * Mennyire hihető, hogy a lemez ezzel a felépítéssel FAT12?
 * A FAT 3. bájtja szándékosan nem számít: a VT-DOS 1.2 "F9 FF 0F" kezdetű FAT-ot is ír,
 * és az 55 AA boot szignatúrát sem teszi ki.
 */
function fatScoreGeometry(bytes: Uint8Array, geo: FatGeometry): number {
  let score = 0;
  for (let f = 0; f < geo.numFATs; f++) {
    const off = (geo.reservedSectors + f * geo.sectorsPerFAT) * geo.bytesPerSector;
    if (off + 2 <= bytes.length && bytes[off] >= 0xF0 && bytes[off + 1] === 0xFF && (bytes[off + 2] & 0x0F) === 0x0F) {
      score += rescueIsConstant(bytes.subarray(off, off + 512)) ? 0 : 2;
    }
  }
  const rootStart = (geo.reservedSectors + geo.numFATs * geo.sectorsPerFAT) * geo.bytesPerSector;
  let valid = 0;
  let bad = 0;
  for (let i = 0; i < geo.rootEntries; i++) {
    const off = rootStart + i * 32;
    if (off + 32 > bytes.length) break;
    if (bytes[off] === 0x00 || bytes[off] === 0xE5) continue;
    if (fatIsValidDirEntry(bytes, off, geo)) valid++;
    else bad++;
  }
  if (valid > bad) score += Math.min(3, valid);
  return score;
}

export function detectFatGeometry(bytes: Uint8Array): FatGeometry | null {
  const bpb = fatReadBpb(bytes);
  if (bpb) {
    const signed = bytes[510] === 0x55 && bytes[511] === 0xAA;
    if (signed || fatScoreGeometry(bytes, bpb) >= 2) return bpb;
  }

  // Sérült boot szektor: a szabványos felépítéseket próbáljuk végig
  const upm = rescueUpmDirectoryQuality(bytes);
  if (upm.valid > upm.bad) return null;
  let best: FatGeometry | null = null;
  let bestScore = 2;
  for (const total of bytes.length > 368640 ? [1440] : [720, 1440]) {
    const geo = fatStandardGeometry(total);
    const score = fatScoreGeometry(bytes, geo);
    if (score > bestScore) {
      best = geo;
      bestScore = score;
    }
  }
  if (best) {
    for (let f = 0; f < best.numFATs; f++) {
      const media = bytes[(best.reservedSectors + f * best.sectorsPerFAT) * 512];
      if (media >= 0xF0 && bytes[(best.reservedSectors + f * best.sectorsPerFAT) * 512 + 1] === 0xFF) {
        best.mediaDescriptor = media;
        break;
      }
    }
  }
  return best;
}

/** A képfájl névleges méretűre egészítése (csonka képfájl), hogy a hiányzó rész is címezhető legyen */
export function padImage(bytes: Uint8Array, size: number, fill: number = MISSING_FILL): Uint8Array {
  const out = new Uint8Array(Math.max(size, bytes.length));
  out.fill(fill, bytes.length);
  out.set(bytes);
  return out;
}

function fatEntry(bytes: Uint8Array, fatStart: number, cluster: number): number {
  const o = fatStart + Math.floor(cluster * 1.5);
  const v = (bytes[o] || 0) | ((bytes[o + 1] || 0) << 8);
  return cluster % 2 === 0 ? v & 0xFFF : v >> 4;
}

/**
 * A FAT másolatok összefésülése: ahol eltérnek, a kevésbé sérült szektorú másolat értéke nyer.
 */
export function mergeFatTables(bytes: Uint8Array, geo: FatGeometry): { entries: Uint16Array; differing: number[]; badSectors: string[] } {
  const limit = fatClusterLimit(geo);
  const entries = new Uint16Array(limit);
  const differing: number[] = [];
  const badSectors: string[] = [];
  const starts: number[] = [];
  for (let f = 0; f < geo.numFATs; f++) {
    starts.push((geo.reservedSectors + f * geo.sectorsPerFAT) * geo.bytesPerSector);
  }
  const isValid = (v: number) => v === 0 || (v >= 2 && v < limit) || v >= 0xFF7;

  // Másolatonként és szektoronként a hibapontok
  const penalties = starts.map((start, f) => {
    const list: number[] = [];
    for (let s = 0; s < geo.sectorsPerFAT; s++) {
      const secOff = start + s * geo.bytesPerSector;
      const from = Math.max(2, Math.ceil(s * geo.bytesPerSector / 1.5));
      const to = Math.min(limit, Math.floor(((s + 1) * geo.bytesPerSector - 1) / 1.5));
      let invalid = 0;
      for (let c = from; c < to; c++) if (!isValid(fatEntry(bytes, start, c))) invalid++;
      const sector = bytes.subarray(secOff, secOff + geo.bytesPerSector);
      if (invalid > 0) badSectors.push(`${f + 1}. FAT ${s + 1}. szektor (${invalid} hibás bejegyzés)`);
      // A csupa azonos bájt jellemzően kiolvashatatlan szektor kitöltése
      list.push(invalid + (sector.length === 0 || rescueIsConstant(sector) ? 1 : 0));
    }
    return list;
  });

  for (let c = 0; c < limit; c++) {
    const values = starts.map(s => fatEntry(bytes, s, c));
    let pick = 0;
    if (values.length > 1 && values[0] !== values[1]) {
      if (c >= 2) differing.push(c);
      const sec = Math.floor(Math.floor(c * 1.5) / geo.bytesPerSector);
      if (isValid(values[0]) !== isValid(values[1])) pick = isValid(values[0]) ? 0 : 1;
      else if (penalties[1][sec] < penalties[0][sec]) pick = 1;
    }
    entries[c] = values[pick];
  }
  return { entries, differing, badSectors };
}

// --- Gazdátlan adatok kimentése ---

/** Egybefüggő, gazdátlan adatterület fájlokra bontása a felismerhető CAS fejlécek mentén */
function rescueCarve(data: Uint8Array, unitSize: number): { ext: string; bytes: Uint8Array; notes: string[] }[] {
  const out: { ext: string; bytes: Uint8Array; notes: string[] }[] = [];
  const isCasStart = (off: number) => {
    if (off + 128 > data.length) return false;
    if ((data[off] !== 0x11 && data[off] !== 0x01) || data[off + 1] > 1) return false;
    for (let i = 6; i < 128; i++) if (data[off + i] !== 0) return false;
    return CasParser.parse(data.subarray(off)) !== null;
  };
  let pos = 0;
  while (pos < data.length) {
    let end = pos + unitSize;
    while (end < data.length && !isCasStart(end)) end += unitSize;
    if (isCasStart(pos)) {
      const exact = CasParser.parse(data.subarray(pos))!.exactLength;
      if (pos + exact <= end) {
        out.push({ ext: 'CAS', bytes: data.slice(pos, pos + exact), notes: ['A CAS fejléc alapján felismert fájl.'] });
        const next = pos + Math.ceil(exact / unitSize) * unitSize;
        if (next < end && !rescueIsConstant(data.subarray(next, end))) {
          out.push({ ext: 'BIN', bytes: data.slice(next, end), notes: ['Ismeretlen eredetű töredék.'] });
        }
      } else {
        out.push({ ext: 'CAS', bytes: data.slice(pos, end), notes: [`CAS töredék: a fejléc szerint ${exact} bájtos, de csak ${end - pos} bájt van meg.`] });
      }
    } else if (!rescueIsConstant(data.subarray(pos, end))) {
      out.push({ ext: 'BIN', bytes: data.slice(pos, end), notes: ['Ismeretlen eredetű töredék.'] });
    }
    pos = end;
  }
  return out;
}

/** A tartalomból kiolvasható gyanús jelek */
function rescueCheckContent(file: RescuedFile): void {
  const { bytes } = file;
  const suspicious: number[] = [];
  const sectors = Math.ceil(bytes.length / 512);
  for (let s = 0; s + 1 < sectors; s++) {
    const sec = bytes.subarray(s * 512, (s + 1) * 512);
    if ((sec[0] === 0xE5 || sec[0] === 0xF6) && rescueIsConstant(sec)) suspicious.push(s + 1);
  }
  if (suspicious.length > 0) {
    file.notes.push(`Formázási mintával (E5/F6) kitöltött szektor a fájl belsejében: ${rescueRanges(suspicious)}. Lehet eredeti tartalom is, de érdemes ellenőrizni.`);
    if (file.status === 'ok') file.status = 'suspect';
  }
  if (file.ext.toUpperCase() === 'CAS' && bytes.length >= 128) {
    const cas = CasParser.parse(bytes);
    if (!cas) {
      file.notes.push('A CAS fejléc hiányzik vagy sérült.');
      if (file.status === 'ok') file.status = 'suspect';
    } else if (cas.exactLength > bytes.length) {
      file.notes.push(`A CAS fejléc szerint ${cas.exactLength} bájtosnak kellene lennie, de csak ${bytes.length} bájt.`);
      if (file.status === 'ok') file.status = 'suspect';
    }
  }
}

// --- FAT12 mentés ---

interface FatWalkEntry {
  file: RescuedFile;
  firstCluster: number;
  size: number;
}

class FatRescuer {
  private bytes: Uint8Array;
  private presentLength: number;
  private geo: FatGeometry;
  private fat: Uint16Array;
  private limit: number;
  private clusterSize: number;
  private dataStart: number;
  private owner = new Map<number, string>();
  private crossLinked = new Set<number>();
  private visitedDirs = new Set<number>();
  private live: FatWalkEntry[] = [];
  private deleted: FatWalkEntry[] = [];
  private report: RescueReport = { system: 'DOS', issues: [], files: [], directories: [], volumeLabel: '' };

  constructor(bytes: Uint8Array, geo: FatGeometry, presentLength: number) {
    this.geo = geo;
    this.presentLength = presentLength;
    this.bytes = padImage(bytes, geo.totalSectors * geo.bytesPerSector);
    this.limit = fatClusterLimit(geo);
    this.clusterSize = geo.sectorsPerCluster * geo.bytesPerSector;
    this.dataStart = (geo.reservedSectors + geo.numFATs * geo.sectorsPerFAT) * geo.bytesPerSector + geo.rootEntries * 32;
    const merged = mergeFatTables(this.bytes, geo);
    this.fat = merged.entries;

    if (!geo.fromBpb) {
      this.issue('error', 'A boot szektor sérült: a lemez felépítését a tartalmából kellett kikövetkeztetni.');
    } else {
      const signed = this.bytes[510] === 0x55 && this.bytes[511] === 0xAA;
      const fatOff = geo.reservedSectors * 512;
      if (!signed && this.bytes[fatOff + 2] !== 0xFF) {
        this.issue('info', 'Nem szabványos FAT-azonosító (VT-DOS 1.2 formázás). Az adatokat nem érinti.');
      }
    }
    const nominal = geo.totalSectors * geo.bytesPerSector;
    if (this.presentLength < nominal) {
      this.issue('error', `Csonka képfájl: ${this.presentLength} bájt a szükséges ${nominal} helyett, a vége hiányzik.`);
    }
    for (const s of merged.badSectors) this.issue('error', `Sérült FAT: ${s}.`);
    if (merged.differing.length > 0) {
      this.issue('error', `A két FAT másolat ${merged.differing.length} bejegyzésben eltér (klaszter: ${rescueRanges(merged.differing)}); mindenhol az épebb másolatot használtam.`);
    }
  }

  private issue(severity: RescueIssue['severity'], message: string): void {
    this.report.issues.push({ severity, message });
  }

  private clusterData(cluster: number): Uint8Array {
    const off = this.dataStart + (cluster - 2) * this.clusterSize;
    return this.bytes.subarray(off, off + this.clusterSize);
  }

  private isTruncated(cluster: number): boolean {
    return this.dataStart + (cluster - 1) * this.clusterSize > this.presentLength;
  }

  /** Lánc követése, amíg értelmes; problem: miért szakadt meg */
  private follow(start: number): { chain: number[]; problem: string } {
    const chain: number[] = [];
    const seen = new Set<number>();
    let c = start;
    while (true) {
      if (c < 2 || c >= this.limit) return { chain, problem: `érvénytelen klaszterszám (${c})` };
      if (seen.has(c)) return { chain, problem: `önmagába visszatérő lánc (${c}. klaszter)` };
      seen.add(c);
      chain.push(c);
      const next = this.fat[c];
      if (next >= 0xFF8) return { chain, problem: '' };
      if (next === 0) return { chain, problem: `a lánc szabad klaszterre fut (${c}. után)` };
      if (next === 0xFF7) return { chain, problem: `hibásnak jelölt klaszter (${c}. után)` };
      c = next;
    }
  }

  private claim(cluster: number, who: string): void {
    if (this.owner.has(cluster) && this.owner.get(cluster) !== who) this.crossLinked.add(cluster);
    else this.owner.set(cluster, who);
  }

  /** Folytatás keresése megszakadt láncnál: a közvetlenül következő gazdátlan klaszterek */
  private extend(chain: number[], needed: number, who: string): number {
    let added = 0;
    while (chain.length > 0 && chain.length < needed) {
      const next = chain[chain.length - 1] + 1;
      if (next >= this.limit || this.owner.has(next)) break;
      if (rescueIsConstant(this.clusterData(next)) && this.fat[next] === 0) break;
      this.owner.set(next, who);
      chain.push(next);
      added++;
    }
    return added;
  }

  private looksLikeDirectory(cluster: number): boolean {
    const d = this.clusterData(cluster);
    return rescueReadName(d, 0, 11, 0xFF) === '.' && (d[11] & 0x10) !== 0 &&
      rescueReadName(d, 32, 11, 0xFF) === '..' && (d[43] & 0x10) !== 0;
  }

  private walkDirectory(buf: Uint8Array, path: string): void {
    let afterEnd = false;
    let bad = 0;
    for (let off = 0; off + 32 <= buf.length; off += 32) {
      if (buf[off] === 0x00) { afterEnd = true; continue; }
      const isDeleted = buf[off] === 0xE5;
      const raw = buf.slice(off, off + 32);
      if (isDeleted) {
        if (rescueIsConstant(raw)) continue;
        raw[0] = 0x5F; // '_' : a név első betűje törléskor elvész
      }
      if (raw[0] === 0x2E && (raw[11] & 0x10) !== 0) continue; // . és ..
      if (raw[11] === 0x0F) continue; // hosszú fájlnév
      if (!fatIsValidDirEntry(raw, 0, this.geo)) {
        if (!isDeleted) bad++;
        continue;
      }
      if ((raw[11] & 0x08) !== 0) {
        if (!isDeleted && !afterEnd && path === '' && !this.report.volumeLabel) {
          this.report.volumeLabel = rescueReadName(raw, 0, 11, 0xFF);
        }
        continue;
      }
      const name = rescueReadName(raw, 0, 8, 0xFF);
      const ext = rescueReadName(raw, 8, 3, 0xFF);
      const firstCluster = raw[26] | (raw[27] << 8);
      const size = (raw[28] | (raw[29] << 8) | (raw[30] << 16) | (raw[31] << 24)) >>> 0;
      const timeVal = raw[22] | (raw[23] << 8);
      const dateVal = raw[24] | (raw[25] << 8);
      const full = path ? `${path}/${rescueFullName(name, ext)}` : rescueFullName(name, ext);

      if ((raw[11] & 0x10) !== 0) {
        if (!isDeleted) this.enterDirectory(firstCluster, full, raw[11], timeVal, dateVal);
        continue;
      }
      const entry: FatWalkEntry = {
        firstCluster,
        size,
        file: {
          dir: path, user: 0, name, ext, attr: raw[11], timeVal, dateVal,
          bytes: new Uint8Array(0), status: isDeleted ? 'deleted' : 'ok', notes: []
        }
      };
      if (afterEnd && !isDeleted) {
        entry.file.notes.push('A könyvtár végjele utáni bejegyzésből került elő.');
        entry.file.status = 'suspect';
      }
      (isDeleted ? this.deleted : this.live).push(entry);
    }
    if (bad > 0) this.issue('error', `${bad} értelmezhetetlen bejegyzés a(z) ${path || 'gyökér'} könyvtárban (kihagyva).`);
  }

  private enterDirectory(cluster: number, path: string, attr: number, timeVal: number, dateVal: number): void {
    if (this.visitedDirs.has(cluster)) {
      this.issue('error', `A(z) ${path} könyvtár egy már bejárt könyvtárra mutat vissza (kihagyva).`);
      return;
    }
    this.visitedDirs.add(cluster);
    this.report.directories.push({ path, attr, timeVal, dateVal });

    const { chain, problem } = this.follow(cluster);
    const who = `${path}/`;
    const usable: number[] = [];
    for (const c of chain) {
      if (this.owner.has(c) || (c !== cluster && this.looksLikeDirectory(c))) {
        this.issue('error', `A(z) ${path} könyvtár lánca idegen klaszterre téved (${c}.).`);
        break;
      }
      this.claim(c, who);
      usable.push(c);
    }
    if (problem) this.issue('error', `A(z) ${path} könyvtár lánca sérült: ${problem}. Hiányozhatnak belőle fájlok.`);
    if (!this.looksLikeDirectory(cluster)) {
      this.issue('error', `A(z) ${path} könyvtár első klasztere (${cluster}.) sérült, elveszhettek bejegyzések.`);
    }
    const buf = new Uint8Array(usable.length * this.clusterSize);
    usable.forEach((c, i) => buf.set(this.clusterData(c), i * this.clusterSize));
    this.walkDirectory(buf, path);
  }

  private readChains(entries: FatWalkEntry[]): void {
    const work = entries.map(e => {
      const who = `${e.file.dir}/${rescueFullName(e.file.name, e.file.ext)}#${e.firstCluster}`;
      const needed = Math.ceil(e.size / this.clusterSize);
      if (e.firstCluster === 0) return { e, who, needed, chain: [] as number[], problem: '' };
      const res = this.follow(e.firstCluster);
      for (const c of res.chain) this.claim(c, who);
      return { e, who, needed, ...res };
    });

    // A pótlás csak azután jöhet, hogy minden ismert lánc lefoglalta a sajátját
    for (const { e, who, needed, chain, problem } of work) {
      const { file } = e;
      const degrade = (note: string) => { file.notes.push(note); file.status = 'partial'; };

      let size = e.size;
      if (size === 0 && chain.length > 0) {
        size = chain.length * this.clusterSize;
        file.notes.push('A könyvtárban 0 méret szerepelt, a méret a lefoglalt klaszterekből származik.');
        file.status = 'suspect';
      } else if (chain.length > needed) {
        file.notes.push(`A lánc hosszabb (${chain.length}) a méretből adódónál (${needed} klaszter).`);
        if (file.status === 'ok') file.status = 'suspect';
      }

      if (chain.length < needed) {
        const had = chain.length;
        const added = this.extend(chain, needed, who);
        degrade(`Megszakadt klaszterlánc${problem ? `: ${problem}` : ''}; ${had} / ${needed} klaszter volt meg.`);
        if (added > 0) file.notes.push(`${added} klaszter a közvetlenül következő gazdátlan területről pótolva (feltételezés).`);
        if (chain.length < needed) file.notes.push(`${needed - chain.length} klaszter hiányzik, helyükön nullák állnak.`);
      } else if (problem) {
        file.notes.push(`Hibás lánczárás: ${problem}; a méret szerinti tartalom megvan.`);
        if (file.status === 'ok') file.status = 'suspect';
      }

      const used = chain.slice(0, Math.ceil(size / this.clusterSize));
      const shared = used.filter(c => this.crossLinked.has(c));
      if (shared.length > 0) degrade(`Más fájllal közös klaszter (keresztkapcsolódás): ${rescueRanges(shared)}.`);
      const missing = used.filter(c => this.isTruncated(c));
      if (missing.length > 0) degrade(`A képfájl csonkasága miatt hiányzó klaszter: ${rescueRanges(missing)}.`);

      const out = new Uint8Array(size);
      out.fill(MISSING_FILL);
      used.forEach((c, i) => out.set(this.clusterData(c).subarray(0, Math.min(this.clusterSize, size - i * this.clusterSize)), i * this.clusterSize));
      file.bytes = out;
      rescueCheckContent(file);
      this.report.files.push(file);
    }
  }

  private recoverOrphanDirectories(): void {
    let n = 0;
    for (let c = 2; c < this.limit; c++) {
      if (this.owner.has(c) || !this.looksLikeDirectory(c) || this.fat[c] === 0) continue;
      if (!this.report.directories.some(d => d.path === LOST_DIR)) {
        this.report.directories.push({ path: LOST_DIR, attr: 0x10, timeVal: 0, dateVal: 0 });
      }
      const path = `${LOST_DIR}/DIR${String(++n).padStart(4, '0')}`;
      this.issue('error', `Gazdátlan könyvtár előkerült a(z) ${c}. klaszterből: ${path}.`);
      this.enterDirectory(c, path, 0x10, 0, 0);
    }
  }

  private recoverDeleted(): void {
    let zeroed = 0;
    for (const e of this.deleted) {
      const needed = Math.ceil(e.size / this.clusterSize);
      if (needed === 0) continue;
      const chain: number[] = [];
      for (let c = e.firstCluster; chain.length < needed && c < this.limit; c++) {
        if (!this.owner.has(c) && this.fat[c] === 0) chain.push(c);
        else if (c === e.firstCluster) break;
      }
      if (chain.length < needed) { zeroed++; continue; }
      const out = new Uint8Array(e.size);
      chain.forEach((c, i) => out.set(this.clusterData(c).subarray(0, Math.min(this.clusterSize, e.size - i * this.clusterSize)), i * this.clusterSize));
      if (rescueIsConstant(out)) { zeroed++; continue; }
      for (const c of chain) this.owner.set(c, 'deleted');
      e.file.bytes = out;
      e.file.notes.push('Törölt fájl; a név első betűje elveszett, a tartalom az egymást követő szabad klaszterekből való (feltételezés).');
      rescueCheckContent(e.file);
      this.report.files.push(e.file);
    }
    if (zeroed > 0) this.issue('info', `${zeroed} törölt fájl tartalma már nem állítható vissza (felülírták vagy kinullázták).`);
  }

  private addLost(bytes: Uint8Array, unallocated: boolean): void {
    for (const part of rescueCarve(bytes, this.clusterSize)) {
      const n = this.report.files.filter(f => f.name.startsWith('LOST')).length + 1;
      this.report.files.push({
        dir: LOST_DIR, user: 0, name: `LOST${String(n).padStart(4, '0')}`, ext: part.ext,
        attr: 0x20, timeVal: 0, dateVal: 0, bytes: part.bytes, status: 'lost',
        notes: [...part.notes, unallocated ? 'Szabadnak jelölt területről.' : 'Lefoglalt, de egyetlen könyvtárban sem szereplő lánc.']
      });
    }
  }

  private recoverLostChains(): void {
    const targets = new Set<number>();
    const lost: number[] = [];
    for (let c = 2; c < this.limit; c++) {
      if (this.owner.has(c) || this.fat[c] === 0 || this.fat[c] === 0xFF7) continue;
      lost.push(c);
      targets.add(this.fat[c]);
    }
    if (lost.length > 0) this.issue('error', `${lost.length} lefoglalt, de gazdátlan klaszter: ${rescueRanges(lost)}.`);
    // Először a láncfejek, utána az esetleges körök maradéka
    for (const c of [...lost.filter(x => !targets.has(x)), ...lost]) {
      if (this.owner.has(c)) continue;
      const chain: number[] = [];
      for (const x of this.follow(c).chain) {
        if (this.owner.has(x)) break;
        this.owner.set(x, 'lost');
        chain.push(x);
      }
      this.addLost(this.join(chain), false);
    }
    // Szabadnak jelölt, de adatot tartalmazó területek
    let run: number[] = [];
    for (let c = 2; c <= this.limit; c++) {
      const hasData = c < this.limit && !this.owner.has(c) && !this.isTruncated(c) && !rescueIsConstant(this.clusterData(c));
      if (hasData) { run.push(c); continue; }
      if (run.length > 0) this.addLost(this.join(run), true);
      run = [];
    }
  }

  private join(chain: number[]): Uint8Array {
    const buf = new Uint8Array(chain.length * this.clusterSize);
    chain.forEach((c, i) => buf.set(this.clusterData(c), i * this.clusterSize));
    return buf;
  }

  public run(): RescueReport {
    const rootStart = this.dataStart - this.geo.rootEntries * 32;
    this.walkDirectory(this.bytes.subarray(rootStart, this.dataStart), '');
    this.recoverOrphanDirectories();
    this.readChains(this.live);
    const bad: number[] = [];
    for (let c = 2; c < this.limit; c++) if (this.fat[c] === 0xFF7) bad.push(c);
    if (bad.length > 0) this.issue('warning', `Hibásnak jelölt klaszter a FAT-ban: ${rescueRanges(bad)}.`);
    this.recoverDeleted();
    this.recoverLostChains();
    return this.report;
  }
}

// --- UPM (CP/M 2.2) mentés ---

interface UpmExtent {
  user: number;
  name: string;
  ext: string;
  attr: number;
  index: number;
  rc: number;
  blocks: number[];
}

function rescueUpm(input: Uint8Array, presentLength: number): RescueReport {
  const report: RescueReport = { system: 'UPM', issues: [], files: [], directories: [], volumeLabel: '' };
  const fmt = detectUpmFormat(input);
  const bytes = padImage(input, fmt.totalSize);
  if (presentLength < fmt.totalSize) {
    report.issues.push({ severity: 'error', message: `Csonka képfájl: ${presentLength} bájt a szükséges ${fmt.totalSize} helyett, a vége hiányzik.` });
  }
  const start = fmt.trackOffset * fmt.sectorsPerTrack * fmt.bytesPerSector;
  const owner = new Map<number, string>();
  const crossLinked = new Set<number>();
  const blockData = (b: number) => bytes.subarray(start + b * fmt.blockSize, start + (b + 1) * fmt.blockSize);
  const truncated = (b: number) => start + (b + 1) * fmt.blockSize > presentLength;

  const groups = new Map<string, UpmExtent[]>();
  const deletedGroups = new Map<string, UpmExtent[]>();
  let badEntries = 0;
  for (let i = 0; i < fmt.maxDirEntries; i++) {
    const raw = bytes.subarray(start + i * 32, start + (i + 1) * 32);
    const deleted = raw[0] === 0xE5;
    if (rescueIsConstant(raw)) {
      if (!deleted) badEntries++;
      continue;
    }
    const ok = (deleted || raw[0] <= 15) && rescueIsValidName(raw, 1, 0x7F, true) && raw[12] < 32 && raw[14] < 16 && raw[15] <= 128;
    if (!ok) {
      if (!deleted) badEntries++;
      continue;
    }
    const blocks: number[] = [];
    for (let b = 0; b < 8; b++) blocks.push(raw[16 + b * 2] | (raw[17 + b * 2] << 8));
    const ent: UpmExtent = {
      user: deleted ? 0 : raw[0],
      name: rescueReadName(raw, 1, 8, 0x7F),
      ext: rescueReadName(raw, 9, 3, 0x7F),
      attr: (raw[9] & 0x80 ? 0x01 : 0) | (raw[10] & 0x80 ? 0x04 : 0),
      index: raw[12] + 32 * raw[14],
      rc: raw[15],
      blocks
    };
    const map = deleted ? deletedGroups : groups;
    const key = `${ent.user}:${ent.name}.${ent.ext}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(ent);
  }
  if (badEntries > 0) report.issues.push({ severity: 'error', message: `${badEntries} értelmezhetetlen katalógusbejegyzés (kihagyva).` });

  for (const [key, exts] of groups) {
    for (const ent of exts) {
      for (const b of ent.blocks) {
        if (b < fmt.dirBlocks || b >= fmt.totalBlocks) continue;
        if (owner.has(b)) crossLinked.add(b);
        else owner.set(b, key);
      }
    }
  }

  const build = (exts: UpmExtent[], deleted: boolean): RescuedFile | null => {
    exts.sort((a, b) => a.index - b.index);
    const first = exts[0];
    const last = exts[exts.length - 1];
    const file: RescuedFile = {
      dir: '', user: first.user, name: first.name, ext: first.ext, attr: first.attr, timeVal: 0, dateVal: 0,
      bytes: new Uint8Array(0), status: deleted ? 'deleted' : 'ok', notes: []
    };
    const degrade = (note: string) => { file.notes.push(note); if (!deleted) file.status = 'partial'; };
    const extentSize = 8 * fmt.blockSize;
    // Hihetetlenül nagy extent sorszám nem foglalhat óriási puffert
    if ((last.index + 1) * extentSize > fmt.totalSize) return null;
    const out = new Uint8Array(last.index * extentSize + last.rc * 128);
    out.fill(MISSING_FILL);
    const present = new Set<number>();
    const badPtr: number[] = [];
    const shared: number[] = [];
    const cut: number[] = [];
    let holes = 0;
    for (const ent of exts) {
      if (present.has(ent.index)) {
        degrade(`Kétszer szereplő ${ent.index}. extent; az első példányt használtam.`);
        continue;
      }
      present.add(ent.index);
      const records = ent === last ? ent.rc : 128;
      for (let i = 0; i < Math.ceil(records / 16); i++) {
        const b = ent.blocks[i];
        const pos = ent.index * extentSize + i * fmt.blockSize;
        if (b === 0) { holes++; continue; }
        if (b < fmt.dirBlocks || b >= fmt.totalBlocks) { badPtr.push(b); continue; }
        if (!deleted && crossLinked.has(b)) shared.push(b);
        if (deleted && owner.has(b)) return null; // azóta felülírták
        if (truncated(b)) cut.push(b);
        out.set(blockData(b).subarray(0, Math.min(fmt.blockSize, out.length - pos)), pos);
      }
    }
    const missing: number[] = [];
    for (let i = 0; i <= last.index; i++) if (!present.has(i)) missing.push(i);
    if (missing.length > 0) degrade(`Hiányzó katalógusbejegyzés (extent: ${rescueRanges(missing)}), helyükön nullák állnak.`);
    if (badPtr.length > 0) degrade(`Érvénytelen blokkmutató: ${badPtr.join(', ')}; helyükön nullák állnak.`);
    if (holes > 0) degrade(`${holes} blokk nincs kitöltve a katalógusban, helyükön nullák állnak.`);
    if (shared.length > 0) degrade(`Más fájllal közös blokk (keresztkapcsolódás): ${rescueRanges(shared)}.`);
    if (cut.length > 0) degrade(`A képfájl csonkasága miatt hiányzó blokk: ${rescueRanges(cut)}.`);
    if (deleted) {
      if (out.length === 0 || rescueIsConstant(out)) return null;
      for (const ent of exts) for (const b of ent.blocks) if (b >= fmt.dirBlocks && b < fmt.totalBlocks) owner.set(b, 'deleted');
      file.notes.push('Törölt fájl; az eredeti felhasználói szám (user) elveszett.');
    }
    file.bytes = out;
    rescueCheckContent(file);
    return file;
  };

  for (const [key, exts] of groups) {
    const f = build(exts, false);
    if (f) report.files.push(f);
    else report.issues.push({ severity: 'error', message: `A(z) ${key} fájl extent sorszáma hibás, a fájl nem rakható össze.` });
  }
  let overwritten = 0;
  for (const exts of deletedGroups.values()) {
    const f = build(exts, true);
    if (f) report.files.push(f);
    else overwritten++;
  }
  if (overwritten > 0) report.issues.push({ severity: 'info', message: `${overwritten} törölt fájl tartalma már nem állítható vissza.` });

  // Gazdátlan blokkok
  let run: number[] = [];
  let n = 0;
  for (let b = fmt.dirBlocks; b <= fmt.totalBlocks; b++) {
    if (b < fmt.totalBlocks && !owner.has(b) && !truncated(b) && !rescueIsConstant(blockData(b))) { run.push(b); continue; }
    if (run.length > 0) {
      const buf = new Uint8Array(run.length * fmt.blockSize);
      run.forEach((x, i) => buf.set(blockData(x), i * fmt.blockSize));
      for (const part of rescueCarve(buf, fmt.blockSize)) {
        report.files.push({
          dir: LOST_DIR, user: 0, name: `LOST${String(++n).padStart(4, '0')}`, ext: part.ext, attr: 0, timeVal: 0, dateVal: 0,
          bytes: part.bytes, status: 'lost', notes: [...part.notes, 'Egyetlen katalógusbejegyzéshez sem tartozó blokkokból.']
        });
      }
      run = [];
    }
  }
  return report;
}

/** UPM formátum a képfájl méretéből; nem szabványos méretnél a 720 KB-os alapformátum */
export function detectUpmFormat(bytes: Uint8Array) {
  const length = bytes.length;
  const formats = Object.values(DISK_FORMATS).filter(f => f.system === 'UPM').sort((a, b) => a.totalSize - b.totalSize);
  const exact = formats.find(f => f.totalSize === length);
  if (exact) return exact;
  // Csonka, vagy néhány ráadás pályával (legfeljebb 82 cilinder) készült kép: csak ha a katalógus értelmes
  const quality = rescueUpmDirectoryQuality(bytes);
  if (length > 737280 + 4 * 9 * 512 || quality.valid === 0 || quality.valid <= quality.bad) {
    throw new Error(`Nem támogatott lemezméret: ${length} bájt, és a tartalma sem ismerhető fel UPM vagy VT-DOS lemezként.`);
  }
  return DISK_FORMATS['96tpi_ds'];
}

export class DiskRescue {
  /**
   * A lemezkép vizsgálata és minden menthető adat összegyűjtése. A bemenetet nem módosítja.
   * presentLength: csonka, utólag kiegészített képfájl ténylegesen meglévő hossza
   */
  public static analyze(bytes: Uint8Array, presentLength: number = bytes.length): RescueReport {
    const geo = detectFatGeometry(bytes);
    const report = geo ? new FatRescuer(bytes, geo, presentLength).run() : rescueUpm(bytes, presentLength);
    const damaged = report.files.filter(f => f.status === 'partial').length;
    if (damaged > 0) report.issues.push({ severity: 'error', message: `${damaged} fájl csak részlegesen menthető.` });
    return report;
  }

  /** Van-e olyan hiba, ami miatt a lemezt módosítás előtt menteni kell */
  public static isDamaged(report: RescueReport): boolean {
    return report.issues.some(i => i.severity === 'error');
  }

  /** Egyedi, ZIP-be és Windowsra is alkalmas útvonal minden megmentett fájlhoz */
  public static archivePaths(report: RescueReport): Map<RescuedFile, string> {
    const used = new Set<string>();
    const result = new Map<RescuedFile, string>();
    const clean = (s: string) => s.replace(/[\x00-\x1F\x7F-\xFF<>:"\\|?*]/g, '_');
    for (const f of report.files) {
      const parts: string[] = [];
      if (f.status === 'deleted') parts.push('_TOROLT');
      if (report.system === 'UPM' && f.user > 0) parts.push(`USER${f.user}`);
      if (f.dir) parts.push(clean(f.dir));
      const base = parts.length ? `${parts.join('/')}/` : '';
      const name = clean(f.name).replace(/\//g, '_');
      const ext = f.ext ? `.${clean(f.ext).replace(/\//g, '_')}` : '';
      let path = `${base}${name}${ext}`;
      for (let i = 2; used.has(path.toUpperCase()); i++) path = `${base}${name}~${i}${ext}`;
      used.add(path.toUpperCase());
      result.set(f, path);
    }
    return result;
  }

  public static statusLabel(status: RescueStatus): string {
    const labels: Record<RescueStatus, string> = {
      ok: 'Ép', suspect: 'Ellenőrizendő', partial: 'Részleges', deleted: 'Törölt', lost: 'Gazdátlan'
    };
    return labels[status];
  }

  public static textReport(report: RescueReport, diskName: string): string {
    const lines = [
      `Lemezmentési jelentés: ${diskName}`,
      `Rendszer: ${report.system === 'DOS' ? 'VT-DOS (FAT12)' : 'UPM (CP/M 2.2)'}`,
      '',
      'Megállapítások:'
    ];
    const sev = { info: 'megjegyzés', warning: 'figyelem', error: 'HIBA' };
    if (report.issues.length === 0) lines.push('  Nem találtam hibát.');
    for (const i of report.issues) lines.push(`  [${sev[i.severity]}] ${i.message}`);
    lines.push('', 'Fájlok:');
    for (const [f, path] of DiskRescue.archivePaths(report)) {
      lines.push(`  ${DiskRescue.statusLabel(f.status).padEnd(14)} ${String(f.bytes.length).padStart(7)} B  ${path}`);
      for (const n of f.notes) lines.push(`                              - ${n}`);
    }
    return lines.join('\r\n') + '\r\n';
  }
}
