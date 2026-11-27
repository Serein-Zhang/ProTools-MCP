/** Explicit, discoverable native workflows. Their results still require outcome-specific readback. */
export const SESSION_ACTIONS = {
  create: 'CreateSession', open: 'OpenSession', close: 'CloseSession', save: 'SaveSession', save_as: 'SaveSessionAs',
} as const;
export const MEDIA_ACTIONS = {
  import_audio: 'ImportAudioToClipList', import_data: 'Import', import_video: 'ImportVideo',
  export_mix: 'ExportMix', export_clips: 'ExportClipsAsFiles', export_aaf_omf: 'ExportSelectedTracksAsAAFOMF',
  bounce_track: 'BounceTrack', export_session_text: 'ExportSessionInfoAsText', export_transcription: 'WriteSelectedTranscriptionToJSONFile',
} as const;
export const HISTORY_ACTIONS = { undo: 'Undo', redo: 'Redo' } as const;
export function workflowCommand(tool: string, action: unknown): string {
  const actions = tool === 'session_command' ? SESSION_ACTIONS : tool === 'media_command' ? MEDIA_ACTIONS : tool === 'history_command' ? HISTORY_ACTIONS : undefined;
  if (!actions || typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new Error(`Unsupported ${tool} action`);
  return (actions as Record<string, string>)[action]!;
}
