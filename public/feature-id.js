// One identifier for the preview, note, branch and worktree. Keep display text unchanged.
const sounds = 'a b v g d e yo zh z i y k l m n o p r s t u f h ts ch sh sch - y - e yu ya'.split(' ');
const latin = new Map(Array.from('абвгдеёжзийклмнопрстуфхцчшщъыьэюя', (letter, i) => [letter, sounds[i]]));

export function slugOf(title) {
  return String(title ?? '').normalize('NFC').toLowerCase().replace(/[а-яё]/g, c => latin.get(c))
    .replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
}

export function featureId(title, slug) {
  const id = slug === undefined || slug === '' ? slugOf(title) : slug;
  if (typeof id !== 'string' || id.length > 60 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)
      || ['project', 'issues', 'reviews'].includes(id)) {
    throw new Error('Choose a different identifier: up to 60 lowercase letters a-z or digits, separated by hyphens. project, issues and reviews are reserved.');
  }
  return id;
}
