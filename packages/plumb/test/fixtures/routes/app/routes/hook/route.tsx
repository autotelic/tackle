import { useOutlet } from "@remix-run/react"

export default function HookLayout() {
  const child = useOutlet()
  return <section>{child}</section>
}
