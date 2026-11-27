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
