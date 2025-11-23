export { VGMParser } from './vgm-parser';
export { MidiConverter } from './midi-converter';
export * from './types';

// Main conversion function for convenience
export function convertVGMToMidi(
  inputPath: string,
  outputPath: string,
  options?: { tempo?: number; verbose?: boolean }
): void {
  const { VGMParser } = require('./vgm-parser');
  const { MidiConverter } = require('./midi-converter');

  const parser = VGMParser.fromFile(inputPath);
  const vgmData = parser.parse();
  const converter = new MidiConverter(vgmData, options);
  converter.exportToFile(outputPath);
}
