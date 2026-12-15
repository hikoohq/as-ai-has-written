export function isDocName(name: string) {
  return name.endsWith('.md') && !/[\\/\p{Cc}]/u.test(name) && !name.includes('..');
}
