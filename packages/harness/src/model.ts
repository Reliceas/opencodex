export type ModelReference = {
  readonly id: string
  readonly providerID: string
  readonly variant?: string
}

export function parseModelReference(input: string): ModelReference {
  const match = /^([^/]+)\/([^#]+)(?:#(.+))?$/.exec(input)
  if (!match) throw new Error("Model must use the format provider/model[#variant]")
  return {
    providerID: match[1],
    id: match[2],
    variant: match[3],
  }
}
