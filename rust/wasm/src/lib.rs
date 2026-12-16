use wasm_bindgen::prelude::*;
fn wire(result: track_layout_core::Result<Vec<f64>>) -> Result<Vec<f64>, JsValue> {
    result.map_err(JsValue::from_str)
}
#[wasm_bindgen]
pub fn query_curve(controls: &[f64], ts: &[f64]) -> Result<Vec<f64>, JsValue> {
    wire(track_layout_core::query_curve(controls, ts))
}
#[wasm_bindgen]
pub fn sample_segment(controls: &[f64], from: f64, to: f64) -> Result<Vec<f64>, JsValue> {
    wire(track_layout_core::sample_segment(controls, from, to))
}
#[wasm_bindgen]
pub fn sample_centerline(controls: &[f64], spacing: f64) -> Result<Vec<f64>, JsValue> {
    wire(track_layout_core::sample_centerline(controls, spacing))
}

/// The same versioned turnout wire format used by the Godot addon.
#[wasm_bindgen]
pub fn sample_turnout(spec: &[f64]) -> Result<Vec<f64>, JsValue> {
    wire(track_layout_core::sample_turnout(spec))
}
