// @ts-nocheck
import * as fs from 'fs';
import * as assert from 'assert';
import { UpmDisk } from './upm_disk.js';
import { FatDisk } from './fat_disk.js';
import { DiskRescue } from './disk_rescue.js';
import { CasParser } from './cas_parser.js';

const eq = assert.strictEqual;

function pattern(seed: number, len: number): Uint8Array {
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) b[i] = (seed * 37 + i * 7 + (i >> 8) * 13) & 0xFF;
  return b;
}
const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const find = (r, name) => r.files.find(f => `${f.name}.${f.ext}` === name);
const errors = r => r.issues.filter(i => i.severity === 'error');

const A = pattern(1, 5000), B = pattern(2, 3000), C = pattern(3, 40000), D = pattern(4, 2500);

function makeFat(): Uint8Array {
  const d = new FatDisk();
  d.createNew('vtdos_720k', 'T.IMG');
  d.writeFile('A.BIN', A);               // klaszter 2–6
  d.createDirectory('SUB');              // 7
  d.setCurrentPath('\\SUB');
  d.writeFile('B.BIN', B);               // 8–10
  d.setCurrentPath('\\');
  d.writeFile('C.BIN', C);               // 11–50
  return d.saveImage();
}
const FAT1 = 512, FAT2 = 2048, ROOT = 3584, DATA = 7168;
function setFat(img, cluster, value) {
  for (const base of [FAT1, FAT2]) {
    const o = base + Math.floor(cluster * 1.5);
    if (cluster % 2 === 0) { img[o] = value & 0xFF; img[o + 1] = (img[o + 1] & 0xF0) | (value >> 8); }
    else { img[o] = (img[o] & 0x0F) | ((value << 4) & 0xF0); img[o + 1] = value >> 4; }
  }
}
/** A javított lemez legyen hibátlan, és a megadott fájl olvasható legyen rajta */
function checkRepaired(img, report, files) {
  const d = new FatDisk();
  d.loadRescued(img, report, 'J.IMG');
  const again = DiskRescue.analyze(d.saveImage());
  assert.deepStrictEqual(errors(again), []);
  for (const [dir, name, data] of files) {
    d.setCurrentPath(dir);
    assert.ok(same(d.readFile(name), data), `${name} a javított lemezen`);
  }
}
const allFat = [['\\', 'A.BIN', A], ['\\SUB', 'B.BIN', B], ['\\', 'C.BIN', C]];

const tests: Record<string, () => void> = {
  'FAT: ép lemez': () => {
    const img = makeFat();
    const r = DiskRescue.analyze(img);
    assert.deepStrictEqual(r.issues, []);
    eq(r.files.length, 3);
    assert.ok(r.files.every(f => f.status === 'ok'));
    checkRepaired(img, r, allFat);
  },
  'FAT: VT-DOS 1.2 azonosító, boot szignatúra nélkül': () => {
    const img = makeFat();
    img[510] = img[511] = 0; img[FAT1 + 2] = img[FAT2 + 2] = 0x0F;
    assert.ok(FatDisk.isFatImage(img));
    const r = DiskRescue.analyze(img);
    assert.ok(!DiskRescue.isDamaged(r));
    assert.ok(same(find(r, 'C.BIN').bytes, C));
  },
  'FAT: sérült boot szektor': () => {
    const img = makeFat();
    img.fill(0xF6, 0, 512);
    const r = DiskRescue.analyze(img);
    eq(r.system, 'DOS');
    assert.ok(DiskRescue.isDamaged(r));
    checkRepaired(img, r, allFat);
  },
  'FAT: az első FAT bármely kitöltéssel elveszett': () => {
    for (const fill of [0x00, 0xE5, 0xF6, 0xFF]) {
      const img = makeFat();
      img.fill(fill, FAT1, FAT1 + 512);
      const r = DiskRescue.analyze(img);
      assert.ok(DiskRescue.isDamaged(r), `kitöltés ${fill}`);
      checkRepaired(img, r, allFat);
      const d = new FatDisk();
      d.load(img, 'X.IMG');
      assert.ok(same(d.readFile('C.BIN'), C), 'közvetlen olvasás a 2. FAT alapján');
    }
  },
  'FAT: megszakadt lánc pótlása': () => {
    const img = makeFat();
    setFat(img, 20, 0);
    const f = find(DiskRescue.analyze(img), 'C.BIN');
    eq(f.status, 'partial');
    assert.ok(same(f.bytes, C));
  },
  'FAT: körbe futó lánc és tartományon kívüli mutató': () => {
    for (const bad of [12, 0xE5E, 0xFF7]) {
      const img = makeFat();
      setFat(img, 20, bad);
      const r = DiskRescue.analyze(img);
      eq(find(r, 'C.BIN').status, 'partial');
      const d = new FatDisk();
      d.load(img, 'X.IMG');
      d.listCurrentDirectory(); d.readFile('C.BIN'); d.getBlockAllocationMap();
    }
  },
  'FAT: keresztkapcsolt fájlok jelzése': () => {
    const img = makeFat();
    setFat(img, 3, 12);
    const r = DiskRescue.analyze(img);
    eq(find(r, 'A.BIN').status, 'partial');
    eq(find(r, 'C.BIN').status, 'partial');
    assert.ok(same(find(r, 'C.BIN').bytes, C));
  },
  'FAT: elveszett gyökérkönyvtár': () => {
    const img = makeFat();
    img.fill(0, ROOT, ROOT + 512);
    const r = DiskRescue.analyze(img);
    const b = find(r, 'B.BIN');
    eq(b.dir, 'TALALT/DIR0001');
    assert.ok(same(b.bytes, B));
    const lost = r.files.filter(f => f.status === 'lost');
    eq(lost.length, 2);
    assert.ok(same(lost[1].bytes.subarray(0, C.length), C));
    checkRepaired(img, r, [['\\TALALT\\DIR0001', 'B.BIN', B]]);
  },
  'FAT: törölt fájl': () => {
    const img = makeFat();
    img[ROOT] = 0xE5;
    for (let c = 2; c <= 6; c++) setFat(img, c, 0);
    const r = DiskRescue.analyze(img);
    const f = r.files.find(x => x.status === 'deleted');
    eq(f.name, '_');
    assert.ok(same(f.bytes, A));
    assert.ok(!DiskRescue.isDamaged(r));
  },
  'FAT: csonka képfájl': () => {
    const img = makeFat().slice(0, DATA + 20 * 1024);
    const r = DiskRescue.analyze(img);
    assert.ok(same(find(r, 'A.BIN').bytes, A));
    eq(find(r, 'A.BIN').status, 'ok');
    eq(find(r, 'C.BIN').status, 'partial');
    const d = new FatDisk();
    d.load(img, 'X.IMG');
    eq(d.saveImage().length, 737280);
  },
  'FAT: önmagára mutató könyvtár': () => {
    const img = makeFat();
    // SUB\B.BIN bejegyzése könyvtár lesz, ami a SUB-ra mutat
    const e = DATA + 5 * 1024 + 64;
    img[e + 11] = 0x10; img[e + 26] = 7;
    const r = DiskRescue.analyze(img);
    assert.ok(DiskRescue.isDamaged(r));
    assert.ok(same(find(r, 'A.BIN').bytes, A));
    const d = new FatDisk();
    d.load(img, 'X.IMG');
    assert.throws(() => d.defragment('original'));
    assert.ok(same(d.saveImage(), img), 'sikertelen defrag nem módosíthat');
  },
  'UPM: ép, hibás mutató, hiányzó extent, törölt fájl': () => {
    const U = 4 * 9 * 512;
    const src = new UpmDisk();
    src.createNew('96tpi_ds', 'U.IMG');
    src.writeFile('A.BIN', A, 0);
    src.writeFile('C.BIN', C, 3); // 3 extent: bejegyzés 1–3
    src.writeFile('D.BIN', D, 0);
    const base = src.saveImage();
    const has = (r, n, data) => assert.ok(same(find(r, n).bytes.subarray(0, data.length), data), n);

    let r = DiskRescue.analyze(base);
    eq(r.system, 'UPM');
    assert.deepStrictEqual(r.issues, []);
    has(r, 'A.BIN', A); has(r, 'C.BIN', C); has(r, 'D.BIN', D);

    let img = base.slice();
    img[U + 32 + 18] = 0xE5; img[U + 32 + 19] = 0xE5;
    r = DiskRescue.analyze(img);
    eq(find(r, 'C.BIN').status, 'partial');
    let d = new UpmDisk();
    d.load(img, 'X.IMG');
    eq(d.readFile('C.BIN', 3).length, find(r, 'C.BIN').bytes.length);
    d.loadRescued(img, r, 'J.IMG');
    assert.deepStrictEqual(errors(DiskRescue.analyze(d.saveImage())), []);
    assert.ok(same(d.readFile('A.BIN', 0).subarray(0, A.length), A));

    img = base.slice();
    img.fill(0xE5, U + 64, U + 96); // a középső extent elveszett
    r = DiskRescue.analyze(img);
    const f = find(r, 'C.BIN');
    eq(f.status, 'partial');
    assert.ok(same(f.bytes.subarray(32768, C.length), C.subarray(32768)), 'a 3. extent a helyén marad');
    eq(r.files.filter(x => x.status === 'lost').length, 1);

    img = base.slice();
    img[U] = 0xE5;
    r = DiskRescue.analyze(img);
    eq(find(r, 'A.BIN').status, 'deleted');
    has(r, 'A.BIN', A);

    r = DiskRescue.analyze(base.slice(0, 60000));
    has(r, 'A.BIN', A);
    eq(find(r, 'D.BIN').status, 'partial');
  },
  'UPM: 360 KB-os lemez és felismerhetetlen fájl': () => {
    const src = new UpmDisk();
    src.createNew('48tpi_ds', 'U.IMG');
    src.writeFile('A.BIN', A, 0);
    const d = new UpmDisk();
    d.load(src.saveImage(), 'U.IMG');
    eq(d.getFormat().system, 'UPM');
    assert.ok(same(d.readFile('A.BIN', 0).subarray(0, A.length), A));
    assert.throws(() => d.load(pattern(9, 30000), 'X.IMG'));
    assert.ok(same(d.readFile('A.BIN', 0).subarray(0, A.length), A), 'sikertelen betöltés után is ép');
  },
  'CasRepair: ép fejléc érintetlen, hibás fejléc a teljes méret szerint javul': () => {
    // 4369 bájtos program, a lemezen 4608 bájtra kerekítve (mint a BFORMAT.CAS)
    const cas = new Uint8Array(4608);
    cas.set(CasParser.createCasHeader(16 + 4369));
    cas.set([0x00, 0x01, 4369 & 0xFF, 4369 >> 8, 0xFF], 128);
    cas.set(pattern(5, 4369), 144);
    // Ugyanez programfejléc nélküli adattal: a tartalma nem íródhat felül
    const data = cas.slice();
    data.set(pattern(6, 16).map(x => x | 1), 128);

    for (const Disk of [FatDisk, UpmDisk]) {
      const d = new Disk();
      Disk === FatDisk ? d.createNew('vtdos_720k') : d.createNew('96tpi_ds');
      const list = () => Disk === FatDisk ? d.listCurrentDirectory() : d.getFiles();
      const full = n => Disk === FatDisk ? d.readFile(n) : d.readFile(n, 0, false);
      d.writeFile('P.CAS', cas); d.writeFile('D.CAS', data);
      assert.ok(list().every(f => !f.casNeedsRepair));
      eq(d.repairFileCasHeader('P.CAS').repaired, false);
      eq(d.repairFileCasHeader('D.CAS').repaired, false);
      assert.throws(() => Disk === FatDisk ? d.setFileAutoRun('D.CAS', true) : d.setFileAutoRun('D.CAS', 0, true));
      assert.ok(same(full('P.CAS'), cas) && same(full('D.CAS'), data));

      const broken = cas.slice(); broken[2] = 8; broken[4] = 0;
      d.writeFile('X.CAS', broken);
      assert.ok(list().find(f => f.fullName === 'X.CAS').casNeedsRepair);
      d.repairFileCasHeader('X.CAS');
      assert.ok(same(full('X.CAS').subarray(6), cas.subarray(6)), 'a programhossz alapján pontos');
      eq(CasParser.parse(full('X.CAS')).exactLength, 144 + 4369);

      // A régi CasRepair által elrontott fejléc: mindkét méret rossz
      broken[130] = 880 & 0xFF; broken[131] = 880 >> 8;
      d.writeFile('Y.CAS', broken);
      d.repairFileCasHeader('Y.CAS');
      eq(CasParser.parse(full('Y.CAS')).exactLength, 4608);
      assert.ok(same(full('Y.CAS').subarray(144), cas.subarray(144)));
      eq(d.repairFileCasHeader('Y.CAS').repaired, false);

      const none = pattern(7, 3000);
      d.writeFile('N.CAS', none);
      const before = full('N.CAS').slice();
      if (before[0] !== 0x11) assert.throws(() => d.repairFileCasHeader('N.CAS'));
      assert.ok(same(full('N.CAS'), before));
    }
  },
  'Véletlen sérülések: nincs kivétel, a javított lemez hibátlan': () => {
    let seed = 12345;
    const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const upm = new UpmDisk();
    upm.createNew('96tpi_ds');
    upm.writeFile('A.BIN', A, 0); upm.writeFile('C.BIN', C, 3);
    for (const [base, limit] of [[makeFat(), DATA + 60 * 1024], [upm.saveImage(), 18432 + 60 * 1024]]) {
      for (let round = 0; round < 400; round++) {
        const img = base.slice();
        for (let k = 0; k <= rnd(6); k++) {
          const s = rnd(limit / 512) * 512;
          const mode = rnd(4);
          if (mode === 3) for (let i = 0; i < 40; i++) img[s + rnd(512)] = rnd(256);
          else img.fill([0x00, 0xE5, 0xF6][mode], s, s + 512);
        }
        const r = DiskRescue.analyze(img);
        const d = r.system === 'DOS' ? new FatDisk() : new UpmDisk();
        d.load(img, 'X.IMG');
        d.getBlockAllocationMap();
        if (r.system === 'DOS') d.listCurrentDirectory();
        d.loadRescued(img, r, 'J.IMG');
        assert.deepStrictEqual(errors(DiskRescue.analyze(d.saveImage())), [], `${r.system} ${round}`);
      }
    }
  }
};

// Valódi lemezkép ellenőrzése: node dist/rescue_test.js LEMEZ.DSK
const imagePath = process.argv[2];
if (imagePath) {
  console.log(DiskRescue.textReport(DiskRescue.analyze(new Uint8Array(fs.readFileSync(imagePath))), imagePath));
} else {
  for (const [name, fn] of Object.entries(tests)) {
    fn();
    console.log(`✓ ${name}`);
  }
  console.log('Lemezmentés: minden teszt sikeres.');
}
