export function firstNames(users: ReadonlyArray<{ name: string }>): string[] {
  return users.map((user) => user.name.trim())
}
