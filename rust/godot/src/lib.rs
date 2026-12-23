mod convert;
mod graph;
mod laying;
use godot::prelude::*;
struct TrackLayoutExtension;
#[gdextension]
unsafe impl ExtensionLibrary for TrackLayoutExtension {}
#[derive(GodotClass)]
#[class(init, base=RefCounted)]
struct TrackLayoutRust {}
fn wire(result: track_layout_core::Result<Vec<f64>>) -> PackedFloat64Array {
    match result {
        Ok(values) => PackedFloat64Array::from(values.as_slice()),
        Err(message) => {
            godot_error!("TrackLayoutRust: {}", message);
            PackedFloat64Array::new()
        }
    }
}
#[godot_api]
impl TrackLayoutRust {
    #[func]
    fn query_curve(&self, controls: PackedFloat64Array, ts: PackedFloat64Array) -> PackedFloat64Array {
        wire(track_layout_core::query_curve(controls.as_slice(),ts.as_slice()))
    }
    #[func]
    fn sample_segment(&self, controls: PackedFloat64Array, from: f64, to: f64) -> PackedFloat64Array {
        wire(track_layout_core::sample_segment(controls.as_slice(),from,to))
    }
    #[func]
    fn sample_centerline(&self, controls: PackedFloat64Array, spacing: f64) -> PackedFloat64Array {
        wire(track_layout_core::sample_centerline(controls.as_slice(),spacing))
    }
    #[func]
    fn sample_turnout(&self, spec: PackedFloat64Array) -> PackedFloat64Array {
        wire(track_layout_core::sample_turnout(spec.as_slice()))
    }
}
