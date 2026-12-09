// Projected tree size (SPEC.md, "Generation > Size"), mirroring the server's TreeSize.
// Full: b + b² + … + b^d nodes from 1 + b + … + b^(d−1) Claude calls.
// Lazy: its first step generates two levels, so it is the full size at depth min(d, 2).
import type { GenerationMode } from './api'

export interface Size {
  nodes: number
  calls: number
}

export function fullSize(breadth: number, depth: number): Size {
  let nodes = 0
  let calls = 0
  let level = 1
  for (let i = 1; i <= depth; i++) {
    calls += level
    level *= breadth
    nodes += level
  }
  return { nodes, calls }
}

export function firstStepSize(breadth: number, depth: number, mode: GenerationMode): Size {
  return fullSize(breadth, mode === 'lazy' ? Math.min(depth, 2) : depth)
}

/** "1 node", "120 nodes", "3,905 nodes". */
export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
}
