/** The ground's height (m) at a point of the board, whose y points down. */
export type TerrainSampler = { getHeight(x: number, y: number): number };
