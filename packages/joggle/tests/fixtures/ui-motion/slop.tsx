export const Dashboard = () => (
  <div className="min-h-screen bg-gradient-to-br from-purple-600 via-fuchsia-500 to-indigo-700 p-8">
    <div className="rounded-2xl border border-white/20 bg-white/10 p-6">
      <div className="rounded-xl border border-white/10 bg-black/20 p-6">
        <div className="rounded-lg border border-white/10 bg-white/5 p-6">
          <span className="animate-pulse rounded-full bg-emerald-400 px-3 py-1 text-xs font-bold uppercase tracking-widest text-emerald-950">
            VERIFIED
          </span>
          <p className="mt-4 font-mono text-xs uppercase tracking-widest text-white/60">
            01 // OVERVIEW
          </p>
          <h1 className="mt-2 bg-gradient-to-r from-white to-purple-200 bg-clip-text text-4xl font-black text-transparent">
            🚀 Supercharge your workflow
          </h1>
          <p className="mt-2 text-lg text-white/80">
            Unlock seamless collaboration with our world-class platform ✨
          </p>
          <button
            type="button"
            className="mt-6 rounded-full bg-gradient-to-r from-fuchsia-500 to-purple-500 px-6 py-2 font-bold text-white shadow-lg"
          >
            Get started
          </button>
        </div>
      </div>
    </div>
  </div>
)
