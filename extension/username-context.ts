import vocabulary from './username-vocabulary.tsv?raw';

const dictionaries = new Map(vocabulary.split('\n').filter((line) => line.includes('\t')).map((line) => {
  const [name, ...words] = line.split('\t');
  return [name, words];
}));

const categories = [
  ['UsernameLatin', 'UsernameLatin'],
  ['UserLatin', 'UserNonLatin'],
  ['TechnicalWords'],
  ['WeakWords'],
];

function wordsIn(...attributes: string[]) {
  const groups = attributes.map((value) =>
    value.toLowerCase().split(/[$"'?%*@!\\/&^#:+~`;,>|<.[\](){}_\d -]+/u).map((word) => word.trim()).filter(Boolean));
  return {
    combined: groups.map((group) => group.join('')).filter(Boolean).join('$'),
    short: new Set(groups.flat().filter((word) => word.length < 4)),
  };
}

function includesWord(value: ReturnType<typeof wordsIn>, name?: string) {
  return name !== undefined && dictionaries.get(name)?.some((word) =>
    word.length < 4 ? value.short.has(word) : value.combined.includes(word));
}

export function htmlUsernameCandidates(fields: HTMLInputElement[]) {
  const attributes = fields.filter((field) => field.type !== 'password').map((field) => {
    const labels = Array.from(field.labels ?? [], (label) => label.textContent?.trim()).filter(Boolean).join(' ');
    const developer = wordsIn(field.name, field.id);
    const user = wordsIn(labels || field.getAttribute('aria-label') || field.placeholder);
    return { field, matches: (latin: string, nonLatin?: string) =>
      includesWord(developer, latin) || includesWord(user, latin) || includesWord(user, nonLatin) };
  }).filter(({ matches }) => !matches('NegativeLatin', 'NegativeNonLatin'));

  return categories.flatMap(([latin, nonLatin]) => {
    const matching = attributes.filter(({ matches }) => matches(latin, nonLatin));
    return matching.length === 1 || matching.length === 2 ? [matching[0].field] : [];
  });
}
