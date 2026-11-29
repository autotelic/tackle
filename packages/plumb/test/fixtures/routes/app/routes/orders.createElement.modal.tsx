import { createElement } from "react"
import { Dialog } from "@/components/ui/dialog"

export default function CreatedOrderModal() {
  return createElement(Dialog, { open: true })
}
