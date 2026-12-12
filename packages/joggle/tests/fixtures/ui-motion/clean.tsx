const services = [
  { name: "billing-worker", status: "healthy", jobs: 128 },
  { name: "mail-relay", status: "degraded", jobs: 42 },
] as const

export const StatusTable = () => (
  <section className="space-y-3">
    <h2 className="text-lg font-medium">Service status</h2>
    <table className="w-full text-sm">
      <thead className="border-b text-left text-muted-foreground">
        <tr>
          <th className="py-2">Service</th>
          <th className="py-2">Status</th>
          <th className="py-2">Jobs</th>
        </tr>
      </thead>
      <tbody className="divide-y">
        {services.map((service) => (
          <tr key={service.name} className="align-middle">
            <td className="py-2 font-medium">{service.name}</td>
            <td className="py-2">
              <Badge variant={service.status === "healthy" ? "secondary" : "warning"}>
                {service.status}
              </Badge>
            </td>
            <td className="py-2 tabular-nums">{service.jobs}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </section>
)

export const RunStatus = ({ error, saving }: { error?: string; saving: boolean }) => (
  <div className="space-y-4">
    <h2 className="text-lg font-medium">Last run</h2>
    {error === undefined ? null : (
      <div role="alert" className="rounded-md border border-destructive px-3 py-2 text-sm">
        <p className="font-medium">Run failed</p>
        <p className="text-muted-foreground">Check the worker log, then retry.</p>
        <button type="button" className="underline">
          Retry
        </button>
      </div>
    )}
    {saving ? (
      <p aria-live="polite" className="text-sm text-muted-foreground">
        Saving...
      </p>
    ) : null}
  </div>
)
