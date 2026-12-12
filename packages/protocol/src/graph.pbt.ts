/*
 * The render graph stores one direction and answers two, so the two answers must agree.
 *
 * `partsOfPage` walks down from a page; `pagesOfPart` walks up from a part. Both are
 * projections of the same `renders` list, and the claim this file pins is exactly that: a
 * direct edge is a direct parent, and a part a route reaches is a part that reaches the
 * route. The existing fixture test walks one four-part tree; this one draws arbitrary
 * graphs, including cycles and self-edges, because a loop is the case a reader's hand-written
 * example never has.
 *
 * What it deliberately does not prove: that the crawler emits the edges. It reads a catalog
 * the test built, so a missing edge in a real catalog is `cutlist`'s test.
 */
import assert from "node:assert/strict"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { emptyCatalog, type Catalog, type CatalogComponent, type RenderEdge } from "./catalog.ts"
import { hasRenderEdges, pagesOfPart, partsOfPage } from "./graph.ts"

const NODES = 6

const pathOf = (node: number): string => `src/part-${node}.tsx`
const nameOf = (node: number): string => `Part${node}`

type Edge = { readonly from: number; readonly to: number }

const edge = gen.record({ from: gen.int(0, NODES - 1), to: gen.int(0, NODES - 1) })

/** A small graph: short enough that cycles and two paths to one part happen often. */
const graph = gen.array(edge, { maxLength: 14 })

/** One catalog from an adjacency list, with every target rendered once (the crawler collapses sites). */
const catalogOf = (edges: ReadonlyArray<Edge>, routeNode?: number): Catalog => {
  const renders = new Map<number, Array<RenderEdge>>()
  for (const { from, to } of edges) {
    const list = renders.get(from) ?? []
    if (!list.some((candidate) => candidate.part === pathOf(to))) {
      list.push({ part: pathOf(to), tag: nameOf(to), line: 1, count: 1 })
    }
    renders.set(from, list)
  }
  const components: Array<CatalogComponent> = Array.from({ length: NODES }, (_, node) => {
    const outgoing = renders.get(node)
    const component: CatalogComponent = {
      path: pathOf(node),
      name: nameOf(node),
      kind: node === routeNode ? "route" : "component",
      tier: node === routeNode ? "local" : "shared",
      owners: [],
      props: [],
      tags: [],
      signature: [],
      documented: false,
    }
    return outgoing === undefined ? component : { ...component, renders: outgoing }
  })
  return { ...emptyCatalog("."), components }
}

propTest(
  "a direct edge is a direct parent",
  property(graph, (edges, cx) => {
    cx.collect(edges.length === 0 ? "no-edges" : "edges")
    const catalog = catalogOf(edges)
    for (const page of catalog.components) {
      const view = partsOfPage({ catalog, page: page.path })
      assert.ok(view !== undefined, page.name + " is in the catalog it was built from")
      const direct = view.direct.map((part) => part.path)
      assert.equal(new Set(direct).size, direct.length, "a page lists a direct edge once")
      for (const part of view.direct) {
        const back = pagesOfPart({ catalog, part: part.path })
        assert.ok(back !== undefined, part.name + " is in the catalog it was reached through")
        assert.ok(
          back.direct.some((parent) => parent.path === page.path),
          part.name + " is reachable from " + page.name + " but does not name it as a parent",
        )
      }
      const transitive = view.transitive.map((part) => part.path)
      assert.equal(new Set(transitive).size, transitive.length, "a page lists a part once")
      assert.ok(!transitive.includes(page.path), page.name + " appears in its own transitive list")
    }
    assert.equal(hasRenderEdges(catalog), edges.length > 0, "edges are present exactly when drawn")
  }),
)

propTest(
  "a part a route reaches reaches the route",
  property(graph, (edges, cx) => {
    const catalog = catalogOf(edges, 0)
    cx.collect(edges.length === 0 ? "no-edges" : "edges")
    const page = pathOf(0)
    const view = partsOfPage({ catalog, page })
    assert.ok(view !== undefined)
    for (const part of [...view.direct, ...view.transitive]) {
      // A self-edge names the page as its own parent; walking up from the page stops at the
      // page, so the route assertion does not apply to the page itself.
      if (part.path === page) continue
      cx.collect("part")
      const back = pagesOfPart({ catalog, part: part.path })
      assert.ok(back !== undefined)
      assert.ok(
        back.routes.some((route) => route.path === page),
        part.name + " is on " + page + " but does not walk back to it",
      )
    }
  }),
)
