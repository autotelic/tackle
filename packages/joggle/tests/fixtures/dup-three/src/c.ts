export function moreNames(users: ReadonlyArray<{ name: string }>): string[] {
  return users.map((user) => user.name.trim())
}
