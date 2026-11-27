import type { Permission } from './policy.js';
export type CommandEffect = 'read' | Permission;

/** Explicit application-level allowlist; registration is transport-internal. */
export const COMMANDS = {
  GetPTSLVersion: { id: 55, effect: 'read' },
  HostReadyCheck: { id: 13, effect: 'read' },
  GetSessionName: { id: 42, effect: 'read' },
  GetSessionPath: { id: 43, effect: 'read' },
  GetSessionSampleRate: { id: 35, effect: 'read' },
  GetSessionTimeCodeRate: { id: 38, effect: 'read' },
  GetSessionAudioRatePullSettings: { id: 40, effect: 'read' },
  GetSessionStartTime: { id: 44, effect: 'read' },
  GetSessionLength: { id: 45, effect: 'read' },
  GetTrackList: { id: 3, effect: 'read' },
  GetClipList: { id: 125, effect: 'read' },
  GetTimeAsType: { id: 118, effect: 'read' },
  GetTaskStatus: { id: 12, effect: 'read' },
  RenameTargetTrack: { id: 8, effect: 'tracks' },
  SetTrackMuteState: { id: 85, effect: 'mix' },
  SetTrackHiddenState: { id: 92, effect: 'navigation' },
  SetTrackInactiveState: { id: 93, effect: 'tracks' },
  ExportSessionInfoAsText: { id: 30, effect: 'read' },
  GetTimelineSelection: { id: 82, effect: 'read' },
  SetTimelineSelection: { id: 81, effect: 'navigation' },
  GetMemoryLocations: { id: 69, effect: 'read' },
  CreateMemoryLocation: { id: 71, effect: 'markers' },
  EditMemoryLocation: { id: 68, effect: 'markers' },
  ClearMemoryLocation: { id: 61, effect: 'markers' },
  GetTransportState: { id: 59, effect: 'read' },
  TogglePlayState: { id: 64, effect: 'transport' },
  GetTransportArmed: { id: 58, effect: 'read' },
} as const satisfies Record<string, { id: number; effect: CommandEffect }>;

export type CommandName = keyof typeof COMMANDS;
