export function humanTitle(name: string, key: string, separator = ' ⁃ '): string {
  const prefix = key + separator;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}
export function cardTitle(human: string, key: string, separator = ' ⁃ '): string {
  return key + separator + human;
}
export function validTitle(title: string): boolean {
  return !!title.trim() && [...title].length <= 255 && !/[\r\n]/.test(title);
}
