import MidiWriter from 'midi-writer-js';
import { VGMData, VGMCommand, ConversionOptions } from './types';

interface ChannelState {
  frequency: number; // For PSG: 10-bit; AY8910: 12-bit period; YM2612: 11-bit F-Num
  volume: number;    // Chip-specific volume
  active: boolean;
  midiNote: number;
  baseMidiNote: number; // The note we initially triggered (for pitch bend reference)
  // YM2612 specific
  block?: number;    // Octave (3 bits)
  // AY8910/YM2612 partial frequency tracking
  freqLSB?: number;
  freqMSB?: number;
}

export class MidiConverter {
  private vgmData: VGMData;
  private options: ConversionOptions;
  private sampleRate = 44100;
  private channels: Map<string, ChannelState> = new Map();
  private tracks: Map<string, { track: any, cursor: number }> = new Map();
  private lastLatchedChannel = 0;

  constructor(vgmData: VGMData, options: ConversionOptions = {}) {
    this.vgmData = vgmData;
    this.options = {
      tempo: options.tempo || 120,
      trackPerChannel: options.trackPerChannel || false,
      verbose: options.verbose || false,
    };

    // Initialize PSG channels (0-2: Tone, 3: Noise)
    for (let i = 0; i < 4; i++) {
      this.channels.set(`psg_${i}`, { frequency: 0, volume: 15, active: false, midiNote: 0, baseMidiNote: 0 });
    }

    // Initialize YM2612 channels (0-2: Port 0, 3-5: Port 1)
    for (let i = 0; i < 6; i++) {
      this.channels.set(`ym2612_${i}`, { 
        frequency: 0, 
        volume: 0, 
        active: false, 
        midiNote: 0, 
        baseMidiNote: 0,
        block: 0,
        freqLSB: 0,
        freqMSB: 0
      });
    }

    // Initialize AY8910 channels (0-2)
    for (let i = 0; i < 3; i++) {
      this.channels.set(`ay8910_${i}`, { 
        frequency: 0, 
        volume: 0, 
        active: false, 
        midiNote: 0, 
        baseMidiNote: 0,
        freqLSB: 0,
        freqMSB: 0
      });
    }
  }

  private getTrack(key: string): { track: any, cursor: number } {
    if (!this.tracks.has(key)) {
      const track = new MidiWriter.Track();
      track.setTempo(this.options.tempo!);
      
      // Add track name/instrument based on key
      if (key.includes('psg')) track.addTrackName('SN76489 PSG ' + key.split('_')[1]);
      else if (key.includes('ym2612')) track.addTrackName('YM2612 FM ' + key.split('_')[1]);
      else if (key.includes('ay8910')) track.addTrackName('AY-3-8910 ' + key.split('_')[1]);

      this.tracks.set(key, { track, cursor: 0 });
    }
    return this.tracks.get(key)!;
  }

  private frequencyToMidiNote(frequency: number): number {
    if (frequency <= 20) return 0; // Filter out very low frequencies
    // MIDI note = 69 + 12 * log2(freq / 440)
    const note = Math.round(69 + 12 * Math.log2(frequency / 440));
    return Math.max(0, Math.min(127, note));
  }

  private frequencyToExactMidi(frequency: number): number {
      if (frequency <= 20) return 0;
      return 69 + 12 * Math.log2(frequency / 440);
  }

  private psgRegisterToFrequency(register: number, clockRate: number): number {
    if (register === 0) return 0;
    // SN76489 frequency = clock / (32 * register)
    return clockRate / (32 * register);
  }

  private ym2612FrequencyToHz(fnum: number, block: number, clockRate: number): number {
    if (fnum === 0) return 0;
    // YM2612 frequency = (fnum * clock) / (144 * 2^(20 - block))
    // Note: clock is usually ~7.6MHz. Formula assumes FM clock.
    // If block is undefined, treat as 0
    const blk = block || 0;
    return (fnum * clockRate) / (144 * Math.pow(2, 20 - blk));
  }

  private ay8910RegisterToFrequency(register: number, clockRate: number): number {
    if (register === 0) return 0;
    // AY-3-8910 frequency = clock / (16 * register)
    return clockRate / (16 * register);
  }

  private samplesToTicks(samples: number, tempo: number): number {
    // Convert VGM samples to MIDI ticks
    // VGM is at 44100 Hz
    // MIDI ticks depend on PPQ (pulses per quarter note) - using 128
    const ppq = 128;
    const seconds = samples / this.sampleRate;
    const quarterNotes = (seconds * tempo) / 60;
    return Math.round(quarterNotes * ppq);
  }

  convert(): any[] {
    let currentTime = 0;
    let activeNotes: Map<string, { note: number; startTime: number; startVolume: number }> = new Map();
    this.tracks.clear(); // Reset tracks

    // Process commands
    // Pass index to handlers for look-ahead
    for (let i = 0; i < this.vgmData.commands.length; i++) {
      const cmd = this.vgmData.commands[i];
      
      if (cmd.type === 'wait' && cmd.samples) {
        currentTime += cmd.samples;
      }
      else if (cmd.type === 'end') {
        break;
      }
      else if (cmd.type === 'psg_write' && cmd.data !== undefined) {
        // SN76489 PSG
        this.handlePSGWrite(cmd.data, currentTime, activeNotes, i);
      }
      else if (cmd.type === 'chip_write') {
        // Handle other chips
        if (cmd.chip === 'YM2612') {
          this.handleYM2612Write(cmd, currentTime, activeNotes);
        }
        else if (cmd.chip === 'AY8910') {
          this.handleAY8910Write(cmd, currentTime, activeNotes);
        }
      }
    }

    // Turn off any remaining notes
    for (const [key, noteInfo] of activeNotes) {
      this.noteOff(key, 0, currentTime, activeNotes);
    }

    return Array.from(this.tracks.values()).map(t => t.track);
  }

  // --- Chip Handling Logic ---

  private handlePSGWrite(
    data: number,
    currentTime: number,
    activeNotes: Map<string, { note: number; startTime: number; startVolume: number }>,
    cmdIndex: number
  ): void {
    if ((data & 0x80) === 0x80) {
      // Latch/Data byte
      const channel = (data >> 5) & 0x03;
      const type = (data >> 4) & 0x01;
      const nibble = data & 0x0F;

      this.lastLatchedChannel = channel;

      if (type === 0) {
        // Tone register - lower 4 bits
        if (channel < 3) { // Ignore noise channel frequency for now
          const key = `psg_${channel}`;
          const state = this.channels.get(key)!;
          const oldFreq = state.frequency;
          
          // Peek ahead check for split-byte updates
          let isMultiByteUpdate = false;
          for (let k = cmdIndex + 1; k < this.vgmData.commands.length; k++) {
             const next = this.vgmData.commands[k];
             if (next.type === 'wait') continue; 
             if (next.type === 'psg_write' && next.data !== undefined) {
                 if ((next.data & 0x80) === 0) {
                     isMultiByteUpdate = true;
                 }
                 break;
             } else {
                 break; 
             }
          }

          // Keep upper 6 bits, set lower 4 bits
          state.frequency = (state.frequency & 0x3F0) | nibble;
          
          if (state.active && state.frequency !== oldFreq) {
            if (!isMultiByteUpdate) {
                this.updateNotePitch(key, channel, currentTime, activeNotes);
            }
          }
        }
      } else {
        // Volume register
        const key = `psg_${channel}`;
        const state = this.channels.get(key)!;
        const oldVolume = state.volume;
        state.volume = nibble;

        if (channel < 3) {
          const wasOff = oldVolume === 0x0F;
          const isOff = nibble === 0x0F;

          if (wasOff && !isOff) {
            // Note ON
            state.active = true;
            this.noteOn(key, channel, currentTime, activeNotes);
          } else if (!wasOff && isOff) {
            // Note OFF
            state.active = false;
            this.noteOff(key, channel, currentTime, activeNotes);
          } else if (!isOff && state.active && oldVolume !== nibble) {
            // Volume change while active -> Send Expression (CC 11)
            const expression = Math.max(0, Math.min(127, 127 - (state.volume * 8)));
            
            const trackState = this.getTrack(key);
            const currentTick = this.samplesToTicks(currentTime, this.options.tempo!);
            const gap = Math.max(0, currentTick - trackState.cursor);
            
            let midiCh = parseInt(key.split('_')[1]) + 1;

            trackState.track.addEvent(new MidiWriter.ControllerChangeEvent({
                controllerNumber: 11,
                controllerValue: expression,
                channel: midiCh,
                delta: gap
            }));
            
            trackState.cursor = currentTick;
          }
        }
      }
    } else {
      // Data byte - upper 6 bits of tone frequency
      const dataBits = data & 0x3F;
      const channel = this.lastLatchedChannel;

      if (channel < 3) {
        const key = `psg_${channel}`;
        const state = this.channels.get(key)!;
        const oldFreq = state.frequency;
        // Set upper 6 bits, keep lower 4 bits
        state.frequency = (dataBits << 4) | (state.frequency & 0x0F);

        if (state.active && state.frequency !== oldFreq) {
             this.updateNotePitch(key, channel, currentTime, activeNotes);
        }
      }
    }
  }

  private handleYM2612Write(
    cmd: VGMCommand,
    currentTime: number,
    activeNotes: Map<string, { note: number; startTime: number; startVolume: number }>
  ): void {
    if (cmd.register === undefined || cmd.data === undefined || cmd.port === undefined) return;

    const port = cmd.port;
    const reg = cmd.register;
    const data = cmd.data;

    // Key On/Off (0x28) - Port 0 only? The spec says 0x28 is usually on Port 0 but controls all channels
    if (port === 0 && reg === 0x28) {
        const ch = data & 0x07; // 0-2 or 4-6? No, bits 0-2 determine channel within port? 
        // Spec: D0-D2 = Channel (0-2 for Ch1-3, 4-6 for Ch4-6). D4-D7 = Slots.
        // Wait, standard mapping:
        // Ch 0-2: 000, 001, 010
        // Ch 3-5: 100, 101, 110 (Bits 2 is set for Ch 4-6)
        
        let channelIndex = -1;
        if ((data & 0x03) < 3) { // Valid channel bits 0-1
             if ((data & 0x04) === 0) {
                 channelIndex = data & 0x03; // Ch 1-3 (0-2)
             } else {
                 channelIndex = (data & 0x03) + 3; // Ch 4-6 (3-5)
             }
        }

        if (channelIndex !== -1) {
            const key = `ym2612_${channelIndex}`;
            const state = this.channels.get(key)!;
            const keyOn = (data & 0xF0) !== 0; // Any slot ON

            if (keyOn && !state.active) {
                state.active = true;
                this.noteOn(key, channelIndex + 4, currentTime, activeNotes); // offset channel for MIDI
            } else if (!keyOn && state.active) {
                state.active = false;
                this.noteOff(key, channelIndex + 4, currentTime, activeNotes);
            }
        }
        return;
    }

    // Frequency Registers
    // A0-A2: F-Num LSB
    // A4-A6: Block & F-Num MSB
    let channelOffset = -1;
    if (reg >= 0xA0 && reg <= 0xA2) {
        channelOffset = reg - 0xA0; // 0, 1, 2
    } else if (reg >= 0xA4 && reg <= 0xA6) {
        channelOffset = reg - 0xA4; // 0, 1, 2
    }

    if (channelOffset !== -1) {
        const channelIndex = channelOffset + (port * 3); // Port 0 -> 0-2, Port 1 -> 3-5
        const key = `ym2612_${channelIndex}`;
        const state = this.channels.get(key)!;

        if (reg >= 0xA0 && reg <= 0xA2) {
            // F-Num LSB
            state.freqLSB = data;
        } else {
            // Block & F-Num MSB
            state.freqMSB = data & 0x07; // Lower 3 bits
            state.block = (data >> 3) & 0x07; // Bits 3-5
        }

        // Update full frequency/fnum
        const oldFreq = state.frequency;
        state.frequency = ((state.freqMSB || 0) << 8) | (state.freqLSB || 0);

        // If note is active, check for pitch change
        if (state.active && state.frequency !== oldFreq) {
             this.updateNotePitch(key, channelIndex + 4, currentTime, activeNotes);
        }
    }
  }

  private handleAY8910Write(
    cmd: VGMCommand,
    currentTime: number,
    activeNotes: Map<string, { note: number; startTime: number; startVolume: number }>
  ): void {
    if (cmd.register === undefined || cmd.data === undefined) return;
    const reg = cmd.register;
    const data = cmd.data;

    // Registers 0-5: Tone Period (Fine/Coarse)
    if (reg <= 5) {
        const channel = Math.floor(reg / 2);
        const key = `ay8910_${channel}`;
        const state = this.channels.get(key)!;
        
        if (reg % 2 === 0) {
            state.freqLSB = data;
        } else {
            state.freqMSB = data & 0x0F; // 4 bits only
        }

        const oldFreq = state.frequency;
        state.frequency = ((state.freqMSB || 0) << 8) | (state.freqLSB || 0);

        if (state.active && state.frequency !== oldFreq) {
             this.updateNotePitch(key, channel + 10, currentTime, activeNotes);
        }
    }
    // Registers 8-10: Volume
    else if (reg >= 8 && reg <= 10) {
        const channel = reg - 8;
        const key = `ay8910_${channel}`;
        const state = this.channels.get(key)!;
        const volume = data & 0x0F; // Fixed volume mode (M bit = 0) - Ignoring envelope for now
        const envelope = (data & 0x10) !== 0;

        // If envelope mode is on, volume is controlled by envelope generator. 
        // For simplicity, treat envelope mode as "loud" or max volume if we don't emulate envelope.
        // Or just map it to a standard volume.
        const effectiveVolume = envelope ? 15 : volume;
        const oldVolume = state.volume;
        state.volume = effectiveVolume;

        if (effectiveVolume > 0 && !state.active) {
            state.active = true;
            this.noteOn(key, channel + 10, currentTime, activeNotes);
        } else if (effectiveVolume === 0 && state.active) {
            state.active = false;
            this.noteOff(key, channel + 10, currentTime, activeNotes);
        }
    }
  }

  // --- Common Note Helpers ---

  private getNoteFrequency(key: string, state: ChannelState): number {
      if (key.startsWith('psg_')) {
          return this.psgRegisterToFrequency(state.frequency, this.vgmData.header.sn76489Clock);
      } else if (key.startsWith('ym2612_')) {
          return this.ym2612FrequencyToHz(state.frequency, state.block || 0, this.vgmData.header.ym2612Clock);
      } else if (key.startsWith('ay8910_')) {
          return this.ay8910RegisterToFrequency(state.frequency, this.vgmData.header.ay8910Clock);
      }
      return 0;
  }

  private noteOn(
    key: string,
    midiChannelOffset: number,
    currentTime: number,
    activeNotes: Map<string, { note: number; startTime: number; startVolume: number }>
  ): void {
    const state = this.channels.get(key)!;
    const freq = this.getNoteFrequency(key, state);
    const midiNote = this.frequencyToMidiNote(freq);

    if (midiNote > 0 && midiNote < 128) {
      state.midiNote = midiNote;
      state.baseMidiNote = midiNote; // Capture base note
      activeNotes.set(key, { note: midiNote, startTime: currentTime, startVolume: state.volume });
      
      const trackState = this.getTrack(key);
      const currentTick = this.samplesToTicks(currentTime, this.options.tempo!);
      const gap = Math.max(0, currentTick - trackState.cursor);

      // Simple velocity mapping
      let velocity = 80;
      if (key.startsWith('psg_')) { 
          velocity = Math.max(20, Math.min(127, 100 - (state.volume * 6)));
      } else { 
          velocity = Math.max(20, Math.min(127, 40 + (state.volume * 5)));
      }

      // Assign unique MIDI channel based on chip/channel
      let midiCh = 1;
      if (key.startsWith('psg_')) midiCh = parseInt(key.split('_')[1]) + 1;
      else if (key.startsWith('ym2612_')) midiCh = parseInt(key.split('_')[1]) + 5;
      else if (key.startsWith('ay8910_')) midiCh = parseInt(key.split('_')[1]) + 11;

      // Reset Pitch Bend before new note
      trackState.track.addEvent(new MidiWriter.PitchBendEvent({
          bend: 0,
          channel: midiCh,
          delta: gap
      }));

      // Note On immediately follows (delta 0 since gap used by PitchBend)
      trackState.track.addEvent(new MidiWriter.NoteOnEvent({
          pitch: midiNote,
          velocity: velocity,
          channel: midiCh,
          wait: `T0`
      }));

      // Advance cursor
      trackState.cursor = currentTick;
    }
  }

  private noteOff(
    key: string,
    midiChannelOffset: number,
    currentTime: number,
    activeNotes: Map<string, { note: number; startTime: number; startVolume: number }>
  ): void {
    if (activeNotes.has(key)) {
      const noteInfo = activeNotes.get(key)!;
      // We don't need duration from start time anymore, just delta from last event (cursor)
      const trackState = this.getTrack(key);
      const currentTick = this.samplesToTicks(currentTime, this.options.tempo!);
      const gap = Math.max(0, currentTick - trackState.cursor);

      let midiCh = 1;
      if (key.startsWith('psg_')) midiCh = parseInt(key.split('_')[1]) + 1;
      else if (key.startsWith('ym2612_')) midiCh = parseInt(key.split('_')[1]) + 5;
      else if (key.startsWith('ay8910_')) midiCh = parseInt(key.split('_')[1]) + 11;

      trackState.track.addEvent(new MidiWriter.NoteOffEvent({
          pitch: noteInfo.note,
          velocity: 64,
          channel: midiCh,
          duration: `T${gap}` // 'duration' is the wait/delta for NoteOffEvent
      }));

      trackState.cursor = currentTick;
      activeNotes.delete(key);
    }
  }

  private updateNotePitch(
      key: string,
      midiChannelOffset: number,
      currentTime: number,
      activeNotes: Map<string, { note: number; startTime: number; startVolume: number }>
  ): void {
      const state = this.channels.get(key)!;
      const freq = this.getNoteFrequency(key, state);
      const newExactNote = this.frequencyToExactMidi(freq);
      
      if (activeNotes.has(key)) {
          const diff = newExactNote - state.baseMidiNote;
          
          // Dynamic Threshold Logic:
          // Bass (psg_2) needs a wide threshold (e.g. 2.5) to allow "decayed sustain" pitch slides 
          // without machine-gun retriggering.
          // Melody channels need a tight threshold (e.g. 0.8) so that actual notes (semitones) 
          // are retriggered as new notes, not bent.
          let threshold = 0.8; 
          if (key === 'psg_2') {
              threshold = 2.5;
          }

          if (Math.abs(diff) <= threshold) {
              // Pitch Bend (within threshold)
              const trackState = this.getTrack(key);
              const currentTick = this.samplesToTicks(currentTime, this.options.tempo!);
              const gap = Math.max(0, currentTick - trackState.cursor);
              
              let midiCh = 1;
              if (key.startsWith('psg_')) midiCh = parseInt(key.split('_')[1]) + 1;
              else if (key.startsWith('ym2612_')) midiCh = parseInt(key.split('_')[1]) + 5;
              else if (key.startsWith('ay8910_')) midiCh = parseInt(key.split('_')[1]) + 11;

              // Map the threshold range to MIDI pitch bend range if needed, 
              // but usually standard bend is +/- 2 semitones for value 8192.
              // We simply map the semitone 'diff' to the bend ratio.
              // Standard: 1.0 bend = 2 semitones.
              const bend = diff / 2.0;

              trackState.track.addEvent(new MidiWriter.PitchBendEvent({
                  bend: bend,
                  channel: midiCh,
                  delta: gap
              }));
              
              trackState.cursor = currentTick;
          } else {
              // Large pitch change -> Retrigger
              this.noteOff(key, midiChannelOffset, currentTime, activeNotes);
              this.noteOn(key, midiChannelOffset, currentTime, activeNotes);
          }
      } else {
          // If state.active is true, we should try to start it.
          if (state.active) {
              this.noteOn(key, midiChannelOffset, currentTime, activeNotes);
          }
      }
  }

  exportToFile(outputPath: string): void {
    const tracks = this.convert();
    const write = new MidiWriter.Writer(tracks);
    require('fs').writeFileSync(outputPath, Buffer.from(write.buildFile()));
  }
}
