export interface VGMHeader {
  fileId: string;
  eofOffset: number;
  version: number;
  sn76489Clock: number;
  ym2413Clock: number;
  gd3Offset: number;
  totalSamples: number;
  loopOffset: number;
  loopSamples: number;
  rate: number;
  ym2612Clock: number;
  ym2151Clock: number;
  vgmDataOffset: number;
  ay8910Clock: number;
  ay8910Type: number;
  ay8910Flags: number;
}

export interface VGMCommand {
  type: string;
  chip?: string;
  port?: number;
  register?: number;
  data?: number;
  samples?: number;
}

export interface VGMData {
  header: VGMHeader;
  commands: VGMCommand[];
}

export interface MidiNote {
  channel: number;
  note: number;
  velocity: number;
  startTime: number;
  duration: number;
}

export interface ConversionOptions {
  tempo?: number;
  trackPerChannel?: boolean;
  verbose?: boolean;
}
