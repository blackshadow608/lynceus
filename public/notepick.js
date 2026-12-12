// Type-to-filter of the note picker (new-task form). Every word typed must be in the name or the path of the note.
// Plain module: the page imports it, and the tests import it too.
export function matchNotes(notes, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return notes.filter((n) => {
    const hay = `${n.label} ${n.file}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
