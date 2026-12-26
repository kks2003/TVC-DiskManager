import { CasInfo } from './types.js';

export class CasParser {
  /**
   * Megvizsgálja, hogy a megadott byte-tömb TVC CAS vagy TVC program formátumú-e,
   * és ha igen, kinyeri a metaadatokat (fejléc, programfejléc, méret, autorun).
   */
  public static parse(data: Uint8Array): CasInfo | null {
    if (!data || data.length < 16) {
      return null;
    }

    // 1. Eset: Szabványos 128-bájtos TVC CAS kazetta / lemez fejléc
    if (data.length >= 128 && (data[0] === 0x11 || data[0] === 0x01)) {
      const fileType = data[0];
      const copyProtected = data[1] !== 0;
      const numBlocks = data[2] | (data[3] << 8);
      const lastBlockLen = data[4] | (data[5] << 8);

      // Érvényesség ellenőrzés
      if (numBlocks > 0 && lastBlockLen >= 0 && lastBlockLen <= 128) {
        const exactLength = 128 + (numBlocks > 0 ? (numBlocks - 1) * 128 + lastBlockLen : 0);

        let hasProgramHeader = false;
        let headerOffset = 128;
        let programType: number | undefined;
        let programLength: number | undefined;
        let autoStart: boolean | undefined;

        // Ha van legalább 16 bájtnyi adat a 128 bájtos fejléc után:
        if (data.length >= 144) {
          const ph0 = data[128];
          const ph1 = data[129];
          const pLen = data[130] | (data[131] << 8);
          const pAuto = data[132];

          // TVC 16-bájtos programfejléc: ph0 = 0x00, ph1 = 0x01 (program) vagy 0x00 (adat)
          if (ph0 === 0x00 && (ph1 === 0x01 || ph1 === 0x00)) {
            hasProgramHeader = true;
            headerOffset = 128;
            programType = ph1;
            programLength = pLen;
            autoStart = (pAuto === 0xFF || (pAuto !== 0x00 && pAuto !== undefined));
          }
        }

        return {
          fileType,
          copyProtected,
          numBlocks,
          lastBlockLen,
          exactLength,
          hasProgramHeader,
          headerOffset,
          programType,
          programLength,
          autoStart
        };
      }
    }

    // 2. Eset: Közvetlen 16-bájtos TVC programfejléc a fájl legelején (offset 0, pl. VT-DOS közvetlen fájlok)
    if (data.length >= 16) {
      const ph0 = data[0];
      const ph1 = data[1];
      const pLen = data[2] | (data[3] << 8);
      const pAuto = data[4];

      if (ph0 === 0x00 && (ph1 === 0x01 || ph1 === 0x00) && pLen > 0 && pLen <= data.length + 128) {
        return {
          fileType: 0x11,
          copyProtected: false,
          numBlocks: Math.ceil((16 + pLen) / 128),
          lastBlockLen: (16 + pLen) % 128 || 128,
          exactLength: 16 + pLen,
          hasProgramHeader: true,
          headerOffset: 0,
          programType: ph1,
          programLength: pLen,
          autoStart: (pAuto === 0xFF || (pAuto !== 0x00 && pAuto !== undefined))
        };
      }
    }

    return null;
  }

  /**
   * Beállítja az AutoRun jelzést a fájl bájtjaiban (0xFF = engedélyezve, 0x00 = tiltva).
   * Visszatér true-val ha a beállítás sikeres volt.
   */
  public static setAutoRun(fileBytes: Uint8Array, enable: boolean): boolean {
    const info = CasParser.parse(fileBytes);
    const autoVal = enable ? 0xFF : 0x00;

    if (info && info.hasProgramHeader) {
      const autoRunOffset = (info.headerOffset || 0) + 4;
      if (fileBytes.length > autoRunOffset) {
        fileBytes[autoRunOffset] = autoVal;
        info.autoStart = enable;
        return true;
      }
    }

    // Programfejléc nélkül a 128. bájttól már a fájl tartalma áll, azt nem szabad felülírni
    return false;
  }

  /** Van-e 128 bájtos CAS fejléc (akár hibás típusbájttal vagy méretekkel) a fájl elején */
  private static hasCasHeader(data: Uint8Array, fileLen: number): boolean {
    if (data.length < 128 || fileLen < 128) return false;
    if (data[0] !== 0x11 && data[0] !== 0x01 && data[0] !== 0x00) return false;
    // A fejléc 6–126. bájtja kitöltetlen; ha nem az, akkor ez már programkód vagy adat
    for (let i = 6; i < 127; i++) {
      if (data[i] !== 0) return false;
    }
    return true;
  }

  /** Van-e 16 bájtos programfejléc a CAS fejléc után (pufferelt, 0x01 típusú fájlban nincs) */
  private static hasTapeProgramHeader(data: Uint8Array, fileLen: number): boolean {
    return data.length >= 144 && fileLen >= 144 && data[0] !== 0x01 &&
      data[128] === 0x00 && (data[129] === 0x01 || data[129] === 0x00);
  }

  /**
   * A fájl pontos hossza (fejlécekkel együtt). A lemezen a fájlméret gyakran 128-ra kerekített,
   * ilyenkor a fejlécben tárolt rövidebb hossz a helyes, ha az utolsó rekordba esik.
   */
  private static resolveExactLength(data: Uint8Array, fileLen: number): number {
    const fits = (len: number) =>
      len === fileLen || (fileLen % 128 === 0 && len < fileLen && fileLen - len < 128);

    const blocks = data[2] | (data[3] << 8);
    const last = data[4] | (data[5] << 8);
    if (blocks > 0 && last <= 128) {
      const byHeader = 128 + (blocks - 1) * 128 + last;
      if (fits(byHeader)) return byHeader;
    }
    if (CasParser.hasTapeProgramHeader(data, fileLen)) {
      const byProgram = 144 + (data[130] | (data[131] << 8));
      if (fits(byProgram)) return byProgram;
    }
    return fileLen;
  }

  /**
   * Ellenőrzi, hogy a CAS fejléc és a 16-bájtos programfejléc értékei összhangban vannak-e a fájlmérettel.
   * overrideLength: a teljes fájl mérete, ha a data csak a fájl elejét tartalmazza.
   */
  public static validateCasHeader(data: Uint8Array, overrideLength?: number): {
    isValid: boolean;
    canRepair: boolean;
    hasProgramHeader: boolean;
    issues: string[];
    curBlocks: number;
    curLastBlockLen: number;
    expectedBlocks: number;
    expectedLastBlockLen: number;
    curProgLen: number;
    expectedProgLen: number;
  } {
    const issues: string[] = [];
    const fileLen = overrideLength !== undefined ? overrideLength : data.length;
    const curBlocks = data.length >= 4 ? (data[2] | (data[3] << 8)) : 0;
    const curLastBlockLen = data.length >= 6 ? (data[4] | (data[5] << 8)) : 0;

    if (!CasParser.hasCasHeader(data, fileLen)) {
      // 128 bájtos fejléc nélküli fájl: közvetlen programfejléccel rendben van, egyébként nem javítható
      const direct = CasParser.parse(data)?.headerOffset === 0;
      if (!direct) issues.push('A fájl elején nincs felismerhető CAS fejléc, ezért nem javítható.');
      return {
        isValid: direct, canRepair: false, hasProgramHeader: direct, issues,
        curBlocks, curLastBlockLen, expectedBlocks: curBlocks, expectedLastBlockLen: curLastBlockLen,
        curProgLen: 0, expectedProgLen: 0
      };
    }

    const exactLen = CasParser.resolveExactLength(data, fileLen);
    const expectedBlocks = Math.floor(exactLen / 128);
    const expectedLastBlockLen = exactLen % 128;

    if (data[0] !== 0x11 && data[0] !== 0x01) {
      issues.push('Érvénytelen CAS fájltípus bájt.');
    }
    // Teli utolsó rekordnál "n blokk + 128 B" és "n+1 blokk + 0 B" ugyanazt jelenti
    const sizesOk = curBlocks > 0 && curLastBlockLen <= 128 && curBlocks * 128 + curLastBlockLen === exactLen;
    if (!sizesOk) {
      issues.push(`CAS blokkméret eltérés: a fejlécben ${curBlocks} blokk és ${curLastBlockLen} B utolsó blokk van, a fájlméret (${fileLen} B) alapján ${expectedBlocks} blokk és ${expectedLastBlockLen} B szükséges (TVC Error 231-et okozhat).`);
    }

    const hasProgramHeader = CasParser.hasTapeProgramHeader(data, fileLen);
    const curProgLen = hasProgramHeader ? data[130] | (data[131] << 8) : 0;
    const expectedProgLen = Math.max(0, exactLen - 144);
    if (hasProgramHeader && curProgLen !== expectedProgLen) {
      issues.push(`Programfejléc méret eltérés: a fejlécben ${curProgLen} B van tárolva, de a fizikai adat ${expectedProgLen} B.`);
    }

    return {
      isValid: issues.length === 0,
      canRepair: issues.length > 0,
      hasProgramHeader,
      issues,
      curBlocks,
      curLastBlockLen,
      expectedBlocks,
      expectedLastBlockLen,
      curProgLen,
      expectedProgLen
    };
  }

  /**
   * Kijavítja a CAS fejlécet és a programfejlécet a CasRepair1.0 logikája szerint.
   * Megszünteti a TVC emulátorokban jelentkező Error 231 (Érvénytelen .CAS fejléc) hibát.
   * fileLen: a teljes fájl mérete, ha a data csak a fájl elejét (első klaszterét / blokkját) tartalmazza.
   */
  public static repairCasHeader(data: Uint8Array, fileLen: number = data.length): { repaired: boolean; changes: string[] } {
    const check = CasParser.validateCasHeader(data, fileLen);
    if (check.isValid) return { repaired: false, changes: [] };
    if (!check.canRepair) throw new Error(check.issues[0]);

    const changes: string[] = [];

    // 1. Típusbyte ellenőrzése
    if (data[0] !== 0x11 && data[0] !== 0x01) {
      data[0] = 0x11;
      changes.push('Fájltípus beállítva 0x11-re (Unbuffered/Program).');
    }

    // 2. Blokkok száma és utolsó blokk hossza a CasRepair1.0 képlete szerint
    if (check.curBlocks * 128 + check.curLastBlockLen !== check.expectedBlocks * 128 + check.expectedLastBlockLen ||
        check.curLastBlockLen > 128 || check.curBlocks === 0) {
      data[2] = check.expectedBlocks & 0xFF;
      data[3] = (check.expectedBlocks >> 8) & 0xFF;
      data[4] = check.expectedLastBlockLen;
      data[5] = 0x00;
      changes.push(`CAS blokkadatok javítva: ${check.curBlocks} blk + ${check.curLastBlockLen} B → ${check.expectedBlocks} blk + ${check.expectedLastBlockLen} B.`);
    }

    // 3. 16-bájtos TVC programfejléc javítása
    if (check.hasProgramHeader && check.curProgLen !== check.expectedProgLen) {
      data[130] = check.expectedProgLen & 0xFF;
      data[131] = (check.expectedProgLen >> 8) & 0xFF;
      changes.push(`Programméret javítva a 16-bájtos fejlécben: ${check.curProgLen} B → ${check.expectedProgLen} B.`);
    }

    return { repaired: changes.length > 0, changes };
  }

  /**
   * TVC ROM FAF7 szerinti hardveres CRC-16 számítás (MUDDLE alapérték: 0x2927 vagy 0x0000)
   */
  public static calculateTvcCrc16(data: Uint8Array, initialCrc: number = 0x2927): number {
    let crc = initialCrc & 0xFFFF;
    for (let i = 0; i < data.length; i++) {
      const byte = data[i];
      for (let bit = 7; bit >= 0; bit--) {
        const bitVal = (byte >> bit) & 1;
        const h = (crc >> 8) & 0xFF;
        const l = crc & 0xFF;
        const a = (bitVal ? 0x80 : 0x00) ^ h;
        const carry = (a & 0x80) !== 0;
        let newH = h;
        let newL = l;
        let carryOut = false;
        if (carry) {
          newH ^= 0x08;
          newL ^= 0x10;
          carryOut = true;
        }
        let hl = (newH << 8) | newL;
        hl = ((hl << 1) + (carryOut ? 1 : 0)) & 0xFFFF;
        crc = hl;
      }
    }
    return crc;
  }

  /**
   * Készít egy érvényes 128 bájtos CAS fejlécet nyers bináris vagy program adathoz.
   */
  public static createCasHeader(
    dataLength: number,
    isProgram: boolean = true,
    autoStart: boolean = false
  ): Uint8Array {
    const header = new Uint8Array(128);
    header[0] = 0x11; // Unbuffered
    header[1] = 0x00; // Nem másolásvédett

    let numBlocks = 0;
    let lastBlockLen = 0;

    if (dataLength > 0) {
      numBlocks = Math.ceil(dataLength / 128);
      lastBlockLen = dataLength % 128;
      if (lastBlockLen === 0) {
        lastBlockLen = 128;
      }
    }

    header[2] = numBlocks & 0xFF;
    header[3] = (numBlocks >> 8) & 0xFF;
    header[4] = lastBlockLen & 0xFF;
    header[5] = (lastBlockLen >> 8) & 0xFF;

    return header;
  }
}
