// Two copies of one shape across two files, and two declarations that contain
// that shape. The exact and contained classes are the point.
export interface User {
  id: string
  name: string
  email: string
}

export interface Account {
  id: string
  name: string
  email: string
  avatar: string
}

// Six declarations carry the same trio without any type naming it, which is the
// `groups` stage's candidate.
export interface CrewPayroll {
  tenantId: string
  region: string
  owner: string
  amount: number
}

export interface CrewInvoice {
  tenantId: string
  region: string
  owner: string
  total: number
}

export interface CrewReport {
  tenantId: string
  region: string
  owner: string
  period: string
}
