// The last word of an action names what happened to the record: `invoice.updated`
// is an update. OCSF and Splunk's CIM both read it, so it lives here, apart from
// either, and each sink carries only this table.

/** 1 create, 2 read, 3 update, 4 delete: the same numbers as OCSF's activity ids. */
export type Verb = 1 | 2 | 3 | 4;

const VERBS: Record<string, Verb> = {
  created: 1,
  added: 1,
  invited: 1,
  read: 2,
  viewed: 2,
  accessed: 2,
  exported: 2,
  downloaded: 2,
  updated: 3,
  changed: 3,
  edited: 3,
  renamed: 3,
  deleted: 4,
  removed: 4,
};

/** The verb the action's last word stands for, or `undefined` for any other word. */
export function verbOf(action: string): Verb | undefined {
  const word = action.slice(action.lastIndexOf(".") + 1);
  // Only the table's own words: "constructor" is a valid word and an Object built-in.
  return Object.hasOwn(VERBS, word) ? VERBS[word] : undefined;
}
