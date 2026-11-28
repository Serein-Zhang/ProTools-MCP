import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

type Row = Record<string, unknown>;
const rec = (v: unknown): Row => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Row : {};

export const TRACK_DATA_PRESET_HELP = 'track_data_preset_path must be a preset that Pro Tools itself saved: File > Import > Session Data, choose any source session, '
  + 'tick only what to bring in under Track Data to Import (for dialogue merges: Clips and Media, Clip Gain, Clip Effects), then use that section\'s Librarian menu > Save Settings As…. '
  + 'Pro Tools saves it by default in ~/Documents/Pro Tools/Pro Tools Presets/Track Data to Import/. It is an encrypted binary .ptpreset: a hand-written or JSON file is refused '
  + '(Cmn_DocumentTooNewException), and none can be generated outside Pro Tools, so none ships with this server. The clip_gain / clips_and_media / volume_automation flags are still '
  + 'required alongside it; clip effects come only from the preset.';

/** Session-data import options Pro Tools insists on. It reports a missing one per attempt; these are all checked up front. */
const SESSION_DATA_FIELDS: Array<[string, string]> = [
  ['audio_options', 'AudioMediaOptions, e.g. "AMOptions_LinkToSourceAudio" or "AMOptions_CopyFromSourceAudio"'],
  ['audio_handle_size', 'integer handle length in milliseconds; the dialog default is 1000'],
  ['video_options', 'VideoMediaOptions, e.g. "VMOptions_LinkToSourceVideo"'],
  ['match_options', 'MatchTrackOptions, e.g. "MTOptions_ImportAsNewTrack" or "MTOptions_MatchTracks"'],
  ['playlist_options', 'MainPlaylistOptions, e.g. "MPOptions_ImportOverlayNewOnExistingPlaylists"'],
  ['timecode_mapping_units', 'TimeCodeMappingOptions, e.g. "TCMOptions_MaintainAbsoluteTimeCodeValues"'],
  ['adjust_session_start_time_to_match_source', 'boolean'],
];
const TRACK_DATA_FLAGS = ['clips_and_media', 'clip_gain', 'volume_automation'];
const isSessionImport = (type: unknown) => type === 'IType_Session' || type === 'Session' || type === 1;

async function fileProblem(value: unknown, field: string, extension: string): Promise<string | null> {
  if (typeof value !== 'string' || !value) return `${field}: missing (absolute path to an existing ${extension} file)`;
  if (!path.isAbsolute(value)) return `${field}: must be an absolute path`;
  if (!value.toLowerCase().endsWith(extension)) return `${field}: must be a ${extension} file`;
  const info = await stat(value).catch(() => null);
  if (!info?.isFile()) return `${field}: no file at ${value}`;
  return null;
}

/** First non-blank byte '{' or '[': a JSON file, which Pro Tools refuses as a preset. */
async function looksLikeJson(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64), 0, 64, 0);
    const first = buffer.subarray(0, bytesRead).toString('latin1').trimStart()[0];
    return first === '{' || first === '[';
  } finally { await handle.close(); }
}

/**
 * Every problem with an Import (IType_Session) request that would otherwise surface one per attempt.
 * An empty list means the request is complete as far as can be checked offline; Pro Tools may still refuse it.
 */
export async function importSessionProblems(params: Row): Promise<string[]> {
  if (!isSessionImport(params.import_type)) return [];
  const problems: string[] = [];
  const source = await fileProblem(params.session_path, 'session_path', '.ptx');
  if (source) problems.push(source);
  if (params.session_data === undefined) problems.push('session_data: missing');
  const data = rec(params.session_data);
  for (const [field, hint] of SESSION_DATA_FIELDS) if (data[field] === undefined) problems.push(`session_data.${field}: missing (${hint})`);
  const mapping = data.timecode_mapping_units;
  if ((mapping === 'TCMOptions_MapStartTimeCodeTo' || mapping === 'MapStartTimeCodeTo' || mapping === 3) && typeof data.timecode_mapping_start_time !== 'string') {
    problems.push('session_data.timecode_mapping_start_time: missing (timecode string; required with MapStartTimeCodeTo)');
  }
  if (data.track_data_to_import === undefined) problems.push('session_data.track_data_to_import: missing');
  const trackData = rec(data.track_data_to_import);
  const preset = await fileProblem(trackData.track_data_preset_path, 'session_data.track_data_to_import.track_data_preset_path', '.ptpreset');
  if (preset) problems.push(preset);
  else if (await looksLikeJson(String(trackData.track_data_preset_path))) {
    problems.push('session_data.track_data_to_import.track_data_preset_path: this file is JSON; Pro Tools accepts only a preset it saved itself');
  }
  for (const flag of TRACK_DATA_FLAGS) if (typeof trackData[flag] !== 'boolean') problems.push(`session_data.track_data_to_import.${flag}: missing (boolean)`);
  return problems;
}

/** .ptpreset files under Pro Tools Presets folders whose names mention import or track data: candidates for track_data_preset_path. */
export async function trackDataPresets(root = path.join(homedir(), 'Documents', 'Pro Tools', 'Pro Tools Presets')): Promise<string[]> {
  const found: string[] = [];
  const folders = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory() && /import|track data/i.test(entry.name));
  for (const folder of folders) {
    const walk = async (dir: string, depth: number): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 3) await walk(full, depth + 1);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ptpreset') && found.length < 50) found.push(full);
      }
    };
    await walk(path.join(root, folder.name), 0);
  }
  return found.sort();
}

const isAudioImport = (type: unknown) => type === 'IType_Audio' || type === 'Audio' || type === 2;
const toNewTrack = (destination: unknown) => destination === 'MDestination_NewTrack' || destination === 'MD_NewTrack' || destination === 3;
const LOCATION_DATA_EXAMPLE = '{"location_type":"SLType_Start","location":{"location":"0","time_type":"TLType_Samples"}}';

/**
 * Problems with an Import (IType_Audio) request found before sending. Observed on Pro Tools 26.11: importing to new
 * tracks without audio_data.location_data fails with "Missing required parameter", though the descriptor marks no field required.
 */
export function importAudioProblems(params: Row): string[] {
  if (!isAudioImport(params.import_type)) return [];
  if (params.audio_data === undefined) return ['audio_data: missing (file_list, audio_operations, audio_destination, audio_location, location_data)'];
  const data = rec(params.audio_data);
  const problems: string[] = [];
  if (!Array.isArray(data.file_list) || data.file_list.length === 0) problems.push('audio_data.file_list: missing (absolute paths of the files to import)');
  else for (const file of data.file_list) if (typeof file !== 'string' || !path.isAbsolute(file)) problems.push(`audio_data.file_list: ${JSON.stringify(file)} is not an absolute path`);
  if (toNewTrack(data.audio_destination) && data.location_data === undefined) {
    problems.push(`audio_data.location_data: missing (required when importing to new tracks), e.g. ${LOCATION_DATA_EXAMPLE}`);
  }
  return problems;
}

/** Channel count and channel mask (0 when absent or not WAVE_FORMAT_EXTENSIBLE) from a RIFF/RF64 WAV header; null when unreadable. */
async function wavLayout(file: string): Promise<{ channels: number; mask: number } | null> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    const head = buffer.subarray(0, bytesRead);
    if (head.length < 12 || !['RIFF', 'RF64'].includes(head.toString('latin1', 0, 4)) || head.toString('latin1', 8, 12) !== 'WAVE') return null;
    for (let offset = 12; offset + 8 <= head.length;) {
      const id = head.toString('latin1', offset, offset + 4), size = head.readUInt32LE(offset + 4);
      if (id === 'fmt ') {
        if (offset + 8 + 16 > head.length) return null;
        const tag = head.readUInt16LE(offset + 8), channels = head.readUInt16LE(offset + 10);
        const mask = tag === 0xfffe && size >= 24 && offset + 8 + 24 <= head.length ? head.readUInt32LE(offset + 8 + 20) : 0;
        return { channels, mask };
      }
      offset += 8 + size + (size % 2);
    }
    return null;
  } finally { await handle.close(); }
}

/**
 * Notes for an audio import of WAV files with more than two channels and no channel layout. Observed on Pro Tools 26.11:
 * such a 10-channel file came in as ten mono tracks named FILE.A1…FILE.A10.
 */
export async function importAudioNotes(params: Row): Promise<string[]> {
  if (!isAudioImport(params.import_type)) return [];
  const files = rec(params.audio_data).file_list;
  if (!Array.isArray(files)) return [];
  const notes: string[] = [];
  for (const file of files) {
    if (typeof file !== 'string' || !/\.wav$/i.test(file)) continue;
    const layout = await wavLayout(file);
    if (!layout || layout.channels <= 2 || layout.mask !== 0) continue;
    notes.push(`${path.basename(file)} has ${layout.channels} channels and no channel layout: Pro Tools imports it as one mono track per channel `
      + `(${path.basename(file, path.extname(file))}.A1…A${layout.channels}). Keep them as separate tracks and rename them by channel unless the user asked for a multichannel track.`);
  }
  return notes;
}
