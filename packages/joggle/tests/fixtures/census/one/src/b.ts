export interface User {
  id: string
  name: string
  email: string
}

export interface Audit {
  id: string
  name: string
  email: string
  at: string
}

export interface CrewSchedule {
  tenantId: string
  region: string
  owner: string
  shift: string
}

export interface CrewRoster {
  tenantId: string
  region: string
  owner: string
  role: string
}

export interface CrewShift {
  tenantId: string
  region: string
  owner: string
  startsAt: string
}
