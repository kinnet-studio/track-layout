//! `TrackLayingRust`: the core's drawing tool for one `TrackGraphRust`.
use crate::{convert, graph::TrackGraphRust};
use godot::prelude::*;
use track_layout_core::{End, LayingSession, Refusal};

/// Lays track as a player draws it: hover a start, hover an end, commit.
/// Positions, heights and gauges are in metres.
///
/// Make it with `for_graph`. Without a graph, hovers and commits are refused as
/// `noGraph`. The settings last from one piece of track to the next. A tension
/// out of range is clamped to 0.1 to 3, and an elevation to -200 to 200. A
/// non-finite number, or a gauge or step that is too small, logs an error and
/// leaves the setting as it was.
#[derive(GodotClass)]
#[class(init, base=RefCounted)]
pub struct TrackLayingRust {
    graph: Option<Gd<TrackGraphRust>>,
    #[init(val = LayingSession::new())]
    session: LayingSession,
    /// How far curves follow their tangents: 0.1 to 3, in steps of 0.1.
    #[var(get = get_tension, set = set_tension)]
    tension: PhantomVar<f64>,
    /// Whether to lay straight track, along the start's tangent if it has one.
    /// The direction in which it meets track at its end is not checked.
    #[var(get = get_straight_line, set = set_straight_line)]
    straight_line: PhantomVar<bool>,
    /// Track joins only track of the same gauge.
    #[var(get = get_gauge, set = set_gauge)]
    gauge: PhantomVar<f64>,
    /// Height of ends off existing track, from the next hover on.
    #[var(get = get_elevation, set = set_elevation)]
    elevation: PhantomVar<f64>,
    /// How far `raise` and `lower` go, at least 0.01.
    #[var(get = get_elevation_step, set = set_elevation_step)]
    elevation_step: PhantomVar<f64>,
}

#[godot_api]
impl TrackLayingRust {
    #[func]
    fn for_graph(graph: Option<Gd<TrackGraphRust>>) -> Gd<Self> {
        let mut laying = Self::new_gd();
        laying.bind_mut().graph = graph;
        laying
    }

    /// Puts the start at a point, or on the track there, and drops the end.
    /// Returns `{ok, end}`. The end's `type` is "free", "besideTrack",
    /// "trackEnd", "branchJoint" or "branchCurve", and it has a `joint`, or a
    /// `segment` and `t`, if it is on or beside track.
    #[func]
    fn hover_start(&mut self, x: f64, y: f64) -> VarDictionary {
        let Some(graph) = &self.graph else {
            return no_graph();
        };
        let hovered = self.session.hover_start(&graph.bind().graph, [x, y]);
        hover_reply(hovered.and(self.session.start().ok_or(Refusal::Incomplete)))
    }

    /// Puts the end at a point, or on the track there, and returns what
    /// `hover_start` does. Refused as `incomplete` before there is a start.
    #[func]
    fn hover_end(&mut self, x: f64, y: f64) -> VarDictionary {
        let Some(graph) = &self.graph else {
            return no_graph();
        };
        let hovered = self.session.hover_end(&graph.bind().graph, [x, y]);
        hover_reply(hovered.and(self.session.end().ok_or(Refusal::Incomplete)))
    }

    /// The curve between the hovered ends, or empty if there is none.
    /// `controls` is all control points, as `TrackLayoutRust` takes them, with
    /// the heights `from` and `to` at the first and last. They run from the end
    /// to the start if `reversed`. `gradient` is the rise from start to end in
    /// percent, or null for a very short curve.
    #[func]
    fn get_preview(&self) -> VarDictionary {
        let session = &self.session;
        let (Some(preview), Some(start), Some(end)) =
            (session.preview(), session.start(), session.end())
        else {
            return VarDictionary::new();
        };
        vdict! {
            "controls" => &convert::flat(&preview.controls),
            "reversed" => preview.reversed,
            "from" => preview.from,
            "to" => preview.to,
            "gradient" => &preview.gradient.map_or(Variant::nil(), |percent| percent.to_variant()),
            "start" => &convert::end(start),
            "end" => &convert::end(end),
        }
    }

    /// Lays the preview and returns `{ok, segment, start_joint, end_joint, x,
    /// y}`, with the point where the track ended. The hovers are gone after
    /// this, also if it is refused.
    #[func(gd_self)]
    fn commit(mut this: Gd<Self>) -> VarDictionary {
        let (graph, laid) = {
            let mut this = this.bind_mut();
            let Some(mut graph) = this.graph.clone() else {
                return no_graph();
            };
            let session = &mut this.session;
            let laid = graph
                .bind_mut()
                .change(|graph, protected| session.commit(graph, protected));
            (graph, laid)
        };
        // Handlers may use this object as well as the graph.
        TrackGraphRust::publish(graph);
        convert::outlive_call(&mut this);
        match laid {
            Ok(laid) => vdict! {
                "ok" => true,
                "segment" => laid.segment,
                "start_joint" => laid.start_joint,
                "end_joint" => laid.end_joint,
                "x" => laid.end_point[0],
                "y" => laid.end_point[1],
            },
            Err(refusal) => convert::refused(refusal.name()),
        }
    }

    /// Drops both hovers and the preview.
    #[func]
    fn cancel(&mut self) {
        self.session.cancel();
    }

    /// Leaves the start the other way. It faces the end unless flipped. The
    /// flip also counts for later hovers, until this is called again; but one
    /// that gave a tangent back its own direction is used only once.
    #[func]
    fn flip_start_tangent(&mut self) {
        self.session.flip_start_tangent();
    }

    /// Reaches the end the other way. Lasts as `flip_start_tangent` does. Track
    /// laid from existing track to a track end that faces it needs this after
    /// the last hover, or it is refused as `extendAngle`. For any other end
    /// between two tracks, the tool picks the direction that makes the gentler
    /// curve and this takes the other; there a flip stays until called again.
    #[func]
    fn flip_end_tangent(&mut self) {
        self.session.flip_end_tangent();
    }

    /// Moves `elevation` up to the next multiple of the step, and with it the
    /// hovered end, or the start while there is no end. An end on existing
    /// track keeps its height, and nothing moves while the start is a branch.
    #[func]
    fn raise(&mut self) {
        self.session.raise();
    }

    /// Like `raise`, but down.
    #[func]
    fn lower(&mut self) {
        self.session.lower();
    }

    #[func]
    fn get_tension(&self) -> f64 {
        self.session.tension()
    }

    #[func]
    fn set_tension(&mut self, tension: f64) {
        log_ignored("tension", tension, self.session.set_tension(tension));
    }

    #[func]
    fn get_straight_line(&self) -> bool {
        self.session.straight_line()
    }

    #[func]
    fn set_straight_line(&mut self, on: bool) {
        self.session.set_straight_line(on);
    }

    #[func]
    fn get_gauge(&self) -> f64 {
        self.session.gauge()
    }

    #[func]
    fn set_gauge(&mut self, metres: f64) {
        log_ignored("gauge", metres, self.session.set_gauge(metres));
    }

    #[func]
    fn get_elevation(&self) -> f64 {
        self.session.elevation()
    }

    #[func]
    fn set_elevation(&mut self, metres: f64) {
        log_ignored("elevation", metres, self.session.set_elevation(metres));
    }

    #[func]
    fn get_elevation_step(&self) -> f64 {
        self.session.elevation_step()
    }

    #[func]
    fn set_elevation_step(&mut self, metres: f64) {
        let set = self.session.set_elevation_step(metres);
        log_ignored("elevation_step", metres, set);
    }
}

fn no_graph() -> VarDictionary {
    convert::refused("noGraph")
}

fn hover_reply(hovered: Result<&End, Refusal>) -> VarDictionary {
    match hovered {
        Ok(end) => vdict! { "ok" => true, "end" => &convert::end(end) },
        Err(refusal) => {
            if refusal == Refusal::BadValue {
                godot_error!("TrackLayingRust: {}", refusal.name());
            }
            convert::refused(refusal.name())
        }
    }
}

fn log_ignored(property: &str, value: f64, set: Result<(), Refusal>) {
    if set.is_err() {
        godot_error!("TrackLayingRust: {property} can't be {value}");
    }
}
