#!/usr/bin/env node

import { Command } from 'commander';
import * as path from 'path';
import * as fs from 'fs';
import { VGMParser } from './vgm-parser';
import { MidiConverter } from './midi-converter';

const program = new Command();

program
  .name('vgm2midi')
  .description('Convert VGM/VGZ (Video Game Music) files to MIDI format')
  .version('0.1.0')
  .argument('<input>', 'Input VGM or VGZ file')
  .option('-o, --output <file>', 'Output MIDI file (default: input filename with .mid extension)')
  .option('-t, --tempo <bpm>', 'MIDI tempo in BPM', '120')
  .option('-v, --verbose', 'Verbose output')
  .action((input, options) => {
    try {
      // Validate input file
      if (!fs.existsSync(input)) {
        console.error(`Error: Input file '${input}' not found`);
        process.exit(1);
      }

      // Determine output file
      let output = options.output;
      if (!output) {
        const parsedPath = path.parse(input);
        output = path.join(parsedPath.dir, `${parsedPath.name}.mid`);
      }

      if (options.verbose) {
        console.log(`Input: ${input}`);
        console.log(`Output: ${output}`);
        console.log(`Tempo: ${options.tempo} BPM`);
        console.log('');
      }

      // Parse VGM file
      if (options.verbose) {
        console.log('Parsing VGM file...');
      }

      const parser = VGMParser.fromFile(input);
      const vgmData = parser.parse();

      if (options.verbose) {
        console.log(`VGM Version: ${(vgmData.header.version / 0x100).toFixed(2)}`);
        console.log(`Total samples: ${vgmData.header.totalSamples}`);
        console.log(`Duration: ${(vgmData.header.totalSamples / 44100).toFixed(2)} seconds`);
        console.log('');

        // Show detected chips
        console.log('Detected sound chips:');
        if (vgmData.header.sn76489Clock > 0) {
          console.log(`  - SN76489 PSG (${vgmData.header.sn76489Clock} Hz)`);
        }
        if (vgmData.header.ym2612Clock > 0) {
          console.log(`  - YM2612 FM (${vgmData.header.ym2612Clock} Hz)`);
        }
        if (vgmData.header.ym2413Clock > 0) {
          console.log(`  - YM2413 FM (${vgmData.header.ym2413Clock} Hz)`);
        }
        if (vgmData.header.ym2151Clock > 0) {
          console.log(`  - YM2151 FM (${vgmData.header.ym2151Clock} Hz)`);
        }
        if (vgmData.header.ay8910Clock > 0) {
          console.log(`  - AY-3-8910 PSG (${vgmData.header.ay8910Clock} Hz)`);
        }
        console.log(`Total commands: ${vgmData.commands.length}`);
        console.log('');
      }

      // Convert to MIDI
      if (options.verbose) {
        console.log('Converting to MIDI...');
      }

      const converter = new MidiConverter(vgmData, {
        tempo: parseInt(options.tempo),
        verbose: options.verbose,
      });

      converter.exportToFile(output);

      console.log(`Successfully converted ${input} to ${output}`);
    } catch (error) {
      console.error('Error:', error instanceof Error ? error.message : String(error));
      if (options.verbose && error instanceof Error && error.stack) {
        console.error(error.stack);
      }
      process.exit(1);
    }
  });

program.parse();
