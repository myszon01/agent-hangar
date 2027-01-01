/** The dashboard's line for a state file that couldn't be restored at start (GET /api/state `warnings`). */

/** Why a state file couldn't be read (storage.ts LoadRefusal), in words. */
const RESTORE_REASON: Record<string, string> = {
  too_large: 'it is larger than Hangar reads',
  not_json: "it isn't valid JSON",
  forbidden_key: 'it holds a key Hangar refuses',
  not_object: "it isn't a JSON object",
  future_schema: 'a newer version of Hangar wrote it',
  bad_schema: "its contents aren't what Hangar expects",
};
const RESTORE_RESET: Record<string, string> = {
  'groups.json': 'Your custom groups were reset',
  'sessions.json': 'The session list was reset',
  'inbox.json': 'The inbox was reset',
  'settings.json': 'Settings are back to their defaults',
};

export function restoreWarning(w: { file: string; reason: string; backup?: string; renamed?: { from: string; to: string }[] }): string {
  if (w.reason === 'duplicate_names' && w.renamed !== undefined) {
    // `from` is the stored name after cleaning, the same as the group that kept it: say it is a second one.
    return `Some group names were changed so each is unique: ${w.renamed.map((r) => `a second group also named "${r.from}" is now "${r.to}"`).join('; ')}.`;
  }
  const name = w.file.split(/[\\/]/).pop() ?? w.file;
  const why = RESTORE_REASON[w.reason] ?? 'it could not be read';
  const reset = RESTORE_RESET[name] ?? 'It was reset';
  return `${name} couldn't be read (${why}). ${reset}${w.backup !== undefined ? `; the old file is kept at ${w.backup}` : ''}.`;
}
