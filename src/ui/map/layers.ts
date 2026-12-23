/** U02 slice C · the map's layer switches (keys 1–6, chips along the top; saved). */
export interface MapLayers {
  places: boolean;
  wonders: boolean;
  roads: boolean;
  air: boolean;
  sea: boolean;
  chaos: boolean;
}
export const LAYER_IDS: readonly (keyof MapLayers)[] = ['places', 'wonders', 'roads', 'air', 'sea', 'chaos'];
