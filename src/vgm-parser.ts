import * as fs from 'fs';
import * as pako from 'pako';
import { VGMHeader, VGMCommand, VGMData } from './types';

export class VGMParser {
  private buffer: Buffer;
  private position: number = 0;

  constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  static fromFile(filePath: string): VGMParser {
    let buffer = fs.readFileSync(filePath);

    // Check if it's a VGZ (gzipped VGM)
    if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
      buffer = Buffer.from(pako.ungzip(buffer));
    }

    return new VGMParser(buffer);
  }

  private readUInt32LE(): number {
    const value = this.buffer.readUInt32LE(this.position);
    this.position += 4;
    return value;
  }

  private readUInt8(): number {
    const value = this.buffer.readUInt8(this.position);
    this.position += 1;
    return value;
  }

  private readUInt16LE(): number {
    const value = this.buffer.readUInt16LE(this.position);
    this.position += 2;
    return value;
  }

  private seek(offset: number): void {
    this.position = offset;
  }

  parseHeader(): VGMHeader {
    this.seek(0);

    const fileId = this.buffer.slice(0, 4).toString('ascii');
    if (fileId !== 'Vgm ') {
      throw new Error('Invalid VGM file: missing "Vgm " identifier');
    }

    this.seek(0x04);
    const eofOffset = this.readUInt32LE();
    const version = this.readUInt32LE();
    const sn76489Clock = this.readUInt32LE();
    const ym2413Clock = this.readUInt32LE();

    this.seek(0x14);
    const gd3Offset = this.readUInt32LE();
    const totalSamples = this.readUInt32LE();
    const loopOffset = this.readUInt32LE();
    const loopSamples = this.readUInt32LE();

    this.seek(0x24);
    const rate = version >= 0x0101 ? this.readUInt32LE() : 0;

    this.seek(0x2C);
    const ym2612Clock = version >= 0x0110 ? this.readUInt32LE() : 0;
    const ym2151Clock = version >= 0x0110 ? this.readUInt32LE() : 0;

    this.seek(0x34);
    let vgmDataOffset = version >= 0x0150 ? this.readUInt32LE() : 0;
    if (vgmDataOffset === 0) {
      vgmDataOffset = 0x40;
    } else {
      vgmDataOffset += 0x34;
    }

    this.seek(0x74);
    const ay8910Clock = version >= 0x0151 ? this.readUInt32LE() : 0;
    const ay8910Type = version >= 0x0151 ? this.readUInt8() : 0;
    const ay8910Flags = version >= 0x0151 ? this.readUInt8() : 0;

    return {
      fileId,
      eofOffset,
      version,
      sn76489Clock,
      ym2413Clock,
      gd3Offset,
      totalSamples,
      loopOffset,
      loopSamples,
      rate,
      ym2612Clock,
      ym2151Clock,
      vgmDataOffset,
      ay8910Clock,
      ay8910Type,
      ay8910Flags,
    };
  }

  parseCommands(header: VGMHeader): VGMCommand[] {
    const commands: VGMCommand[] = [];
    this.seek(header.vgmDataOffset);

    while (this.position < this.buffer.length) {
      const cmd = this.readUInt8();

      // End of sound data
      if (cmd === 0x66) {
        commands.push({ type: 'end' });
        break;
      }

      // Wait commands
      else if (cmd === 0x61) {
        const samples = this.readUInt16LE();
        commands.push({ type: 'wait', samples });
      }
      else if (cmd === 0x62) {
        commands.push({ type: 'wait', samples: 735 });
      }
      else if (cmd === 0x63) {
        commands.push({ type: 'wait', samples: 882 });
      }
      else if ((cmd & 0xF0) === 0x70) {
        const samples = (cmd & 0x0F) + 1;
        commands.push({ type: 'wait', samples });
      }

      // SN76489 PSG
      else if (cmd === 0x50) {
        const data = this.readUInt8();
        commands.push({ type: 'psg_write', chip: 'SN76489', data });
      }

      // YM2612 writes
      else if (cmd === 0x52) {
        const register = this.readUInt8();
        const data = this.readUInt8();
        commands.push({ type: 'chip_write', chip: 'YM2612', port: 0, register, data });
      }
      else if (cmd === 0x53) {
        const register = this.readUInt8();
        const data = this.readUInt8();
        commands.push({ type: 'chip_write', chip: 'YM2612', port: 1, register, data });
      }

      // YM2413 writes
      else if (cmd === 0x51) {
        const register = this.readUInt8();
        const data = this.readUInt8();
        commands.push({ type: 'chip_write', chip: 'YM2413', port: 0, register, data });
      }

      // YM2151 writes
      else if (cmd === 0x54) {
        const register = this.readUInt8();
        const data = this.readUInt8();
        commands.push({ type: 'chip_write', chip: 'YM2151', port: 0, register, data });
      }

      // AY8910 writes
      else if (cmd === 0xA0) {
        const register = this.readUInt8();
        const data = this.readUInt8();
        commands.push({ type: 'chip_write', chip: 'AY8910', port: 0, register, data });
      }

      // Data block
      else if (cmd === 0x67) {
        this.readUInt8(); // 0x66
        const blockType = this.readUInt8();
        const size = this.readUInt32LE();
        this.position += size; // Skip data block
        commands.push({ type: 'data_block', data: blockType });
      }

      // Unknown command - skip
      else {
        // Try to handle unknown commands gracefully
        // Most chip writes are 3 bytes (cmd + addr + data)
        if ((cmd >= 0x30 && cmd <= 0x5F) || (cmd >= 0xA0 && cmd <= 0xBF)) {
          this.position += 2; // Skip 2 bytes
        }
      }
    }

    return commands;
  }

  parse(): VGMData {
    const header = this.parseHeader();
    const commands = this.parseCommands(header);
    return { header, commands };
  }
}
