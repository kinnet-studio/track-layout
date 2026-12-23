//! `TrackGraphRust`: the core's track graph, with its changes as signals.
use crate::convert;
use godot::prelude::*;
use std::collections::{HashSet, VecDeque};
use track_layout_core::{normalize_style, Change, Protected, Refusal, TrackGraph};

/// Joints and the track between them. Positions, heights and gauges are in
/// metres.
///
/// An edit returns `{ok: true, ...}`, or `{ok: false, reason}` if it changed
/// nothing. Signals come after the whole edit, and a handler may edit the
/// graph: the signals of that edit wait until those before them have been
/// delivered. By then a number in a signal may be gone, or belong to newer
/// track.
#[derive(GodotClass)]
#[class(init, base=RefCounted)]
pub struct TrackGraphRust {
    #[init(val = TrackGraph::new())]
    pub(crate) graph: TrackGraph,
    /// Reach of snapping to joints and curves, in metres. 0 means unset: the
    /// reach then follows from the gauge and bed width.
    #[var(get = get_snap_distance, set = set_snap_distance)]
    snap_distance: PhantomVar<f64>,
    /// Metres added to the reach of snapping beside track.
    #[var(get = get_projection_buffer, set = set_projection_buffer)]
    projection_buffer: PhantomVar<f64>,
    /// Style of segments laid from now on, with the save format's keys. Values
    /// that are absent, unknown or of the wrong type get their defaults.
    #[var(get = get_new_segment_style, set = set_new_segment_style)]
    new_segment_style: PhantomVar<VarDictionary>,
    protected: HashSet<u32>,
    /// Changes that no signal has been sent for yet.
    undelivered: VecDeque<Change>,
    delivering: bool,
    base: Base<RefCounted>,
}

/// Marks a delivery as over however it ends, or all later signals would wait
/// for it.
struct Delivery(Gd<TrackGraphRust>);

impl Drop for Delivery {
    fn drop(&mut self) {
        self.0.bind_mut().delivering = false;
    }
}

#[godot_api]
impl TrackGraphRust {
    #[signal]
    fn segment_added(segment: u32);
    #[signal]
    fn segment_removed(segment: u32);
    /// Sent in place of a removal and two additions, so that data kept by
    /// segment number can move to the halves. `first` or `second` can be the
    /// same number as `old`: take the old data out before putting any in.
    #[signal]
    fn segment_split(old: u32, first: u32, second: u32, joint: u32, t: f64);
    #[signal]
    fn segment_elevation_changed(segment: u32);
    /// Sent once after a load or clear, in place of a signal for each segment.
    #[signal]
    fn graph_replaced();

    /// Returns `{ok, joint}`.
    #[func(gd_self)]
    fn create_joint(
        this: Gd<Self>,
        x: f64,
        y: f64,
        tangent_x: f64,
        tangent_y: f64,
        elevation: f64,
    ) -> VarDictionary {
        let joint = Self::edit(this, |graph, _| {
            graph.create_joint([x, y], [tangent_x, tangent_y], elevation)
        });
        convert::log_non_finite_height(elevation);
        convert::reply(joint.map(|n| vdict! { "ok": true, "joint": n }))
    }

    /// Lays a segment from joint `a` to joint `b` and returns `{ok, segment}`.
    /// `controls` is `[x, y]` or `[x0, y0, x1, y1]`: the control points between
    /// the joints. This is the low-level call, which does not check tangents,
    /// gauges or slopes.
    #[func(gd_self)]
    fn connect_joints(
        this: Gd<Self>,
        a: i64,
        b: i64,
        controls: PackedFloat64Array,
        gauge: f64,
    ) -> VarDictionary {
        let segment = Self::edit(this, |graph, _| {
            let a = convert::number(a, Refusal::UnknownJoint)?;
            let b = convert::number(b, Refusal::UnknownJoint)?;
            graph.connect_joints(a, b, &convert::points(controls.as_slice()), gauge)
        });
        convert::reply(segment.map(|n| vdict! { "ok": true, "segment": n }))
    }

    /// Puts a joint into a flat segment at `t`, between 0 and 1, and returns
    /// `{ok, joint, first, second}`.
    #[func(gd_self)]
    fn split_segment(mut this: Gd<Self>, segment: i64, t: f64) -> VarDictionary {
        let (split, change) = {
            let mut this = this.bind_mut();
            let split = this.change(|graph, protected| {
                let segment = convert::number(segment, Refusal::UnknownSegment)?;
                graph.split_segment(segment, t, protected)
            });
            // The core reports a split last, and nothing can be queued behind it
            // while the borrow lasts. After a refusal this is some older change,
            // which the reply doesn't look at.
            this.queue_changes();
            (split, this.undelivered.back().cloned())
        };
        Self::publish(this);
        convert::reply(split.map(|joint| {
            let mut reply = vdict! { "ok": true, "joint": joint };
            if let Some(Change::Split { first, second, .. }) = change {
                reply.set("first", first);
                reply.set("second", second);
            }
            reply
        }))
    }

    /// Removes a segment, and its joints if no other track meets them.
    #[func(gd_self)]
    fn remove_segment(this: Gd<Self>, segment: i64) -> VarDictionary {
        let removed = Self::edit(this, |graph, protected| {
            let segment = convert::number(segment, Refusal::UnknownSegment)?;
            graph.remove_segment(segment, protected)
        });
        convert::reply(removed.map(|()| vdict! { "ok": true }))
    }

    /// Moves a joint, and the ends of the segments that meet it, to a height.
    #[func(gd_self)]
    fn set_joint_elevation(this: Gd<Self>, joint: i64, metres: f64) -> VarDictionary {
        let moved = Self::edit(this, |graph, protected| {
            let joint = convert::number(joint, Refusal::UnknownJoint)?;
            graph.set_joint_elevation(joint, metres, protected)
        });
        convert::log_non_finite_height(metres);
        convert::reply(moved.map(|()| vdict! { "ok": true }))
    }

    /// A protected segment can't be removed, split or moved in height. The mark
    /// goes when the graph is loaded or cleared.
    #[func]
    fn set_segment_protected(&mut self, segment: i64, protected: bool) {
        let Ok(segment) = convert::number(segment, Refusal::UnknownSegment) else {
            return;
        };
        if protected && self.graph.segment(segment).is_some() {
            self.protected.insert(segment);
        } else {
            self.protected.remove(&segment);
        }
    }

    /// Removes all joints and segments. The settings stay.
    #[func(gd_self)]
    fn clear(this: Gd<Self>) {
        Self::edit(this, |graph, _| graph.clear());
    }

    #[func]
    fn joint_numbers(&self) -> PackedInt64Array {
        convert::numbers(self.graph.joint_numbers())
    }

    #[func]
    fn segment_numbers(&self) -> PackedInt64Array {
        convert::numbers(self.graph.segment_numbers())
    }

    /// Empty if there is no such joint. `connections` gives the segment to each
    /// neighbouring joint; `along` and `against` list the neighbours whose
    /// segments leave along and against the tangent.
    #[func]
    fn get_joint(&self, joint: i64) -> VarDictionary {
        let n = convert::number(joint, Refusal::UnknownJoint).ok();
        n.and_then(|n| self.graph.joint(n))
            .map(convert::joint)
            .unwrap_or_default()
    }

    /// Empty if there is no such segment. `start` and `end` are joints, `from`
    /// and `to` the heights there, and `controls` is all control points, as
    /// `TrackLayoutRust` takes them.
    #[func]
    fn get_segment(&self, segment: i64) -> VarDictionary {
        let n = convert::number(segment, Refusal::UnknownSegment).ok();
        n.and_then(|n| self.graph.segment(n))
            .map(convert::segment)
            .unwrap_or_default()
    }

    /// What is under a point: `hit` is "joint", "curve", "edge" or "".
    #[func]
    fn project(&self, x: f64, y: f64) -> VarDictionary {
        let hit = self.graph.project([x, y]);
        convert::hit(hit.unwrap_or_else(|refusal| {
            convert::log_mistake(refusal);
            None
        }))
    }

    /// Where other segments cross this one, as `{other, t, other_t}`.
    #[func]
    fn crossings(&self, segment: i64) -> Array<VarDictionary> {
        convert::number(segment, Refusal::UnknownSegment)
            .map(|n| self.graph.crossings(n))
            .unwrap_or_default()
            .into_iter()
            .map(convert::crossing)
            .collect()
    }

    /// The graph in the web's save format.
    #[func]
    fn save_json(&self) -> GString {
        GString::from(&self.graph.to_json())
    }

    /// Replaces the graph with a saved one. A bad save changes nothing and
    /// returns a `message` as well as the reason.
    #[func(gd_self)]
    fn load_json(this: Gd<Self>, json: GString) -> VarDictionary {
        match Self::edit(this, |graph, _| graph.load_json(&json.to_string())) {
            Ok(()) => vdict! { "ok": true },
            Err(message) => {
                let mut reply = convert::reply(Err(Refusal::BadSave));
                reply.set("message", message);
                reply
            }
        }
    }

    #[func]
    fn get_snap_distance(&self) -> f64 {
        self.graph.snap_distance.unwrap_or(0.0)
    }

    #[func]
    fn set_snap_distance(&mut self, metres: f64) {
        self.graph.snap_distance = Some(metres).filter(|d| d.is_finite() && *d > 0.0);
    }

    #[func]
    fn get_projection_buffer(&self) -> f64 {
        self.graph.projection_buffer
    }

    #[func]
    fn set_projection_buffer(&mut self, metres: f64) {
        // `max` also turns NaN into 0.
        self.graph.projection_buffer = metres.max(0.0);
    }

    #[func]
    fn get_new_segment_style(&self) -> VarDictionary {
        // As segments will store it, which is not always as it was set.
        convert::style(&normalize_style(self.graph.new_segment_style.clone()))
    }

    #[func]
    fn set_new_segment_style(&mut self, style: VarDictionary) {
        self.graph.new_segment_style = convert::read_style(&style);
    }
}

impl TrackGraphRust {
    /// Whether the segment may be neither removed, split nor moved in height.
    #[allow(dead_code)]
    pub(crate) fn is_protected(&self, n: u32) -> bool {
        self.protected.contains(&n)
    }

    /// Runs an edit of the core with the segments protected at that moment.
    /// `publish` must follow, once the borrow has ended.
    pub(crate) fn change<T>(&mut self, edit: impl FnOnce(&mut TrackGraph, Protected) -> T) -> T {
        let protected = &self.protected;
        edit(&mut self.graph, &|n| protected.contains(&n))
    }

    fn edit<T>(mut this: Gd<Self>, edit: impl FnOnce(&mut TrackGraph, Protected) -> T) -> T {
        let result = this.bind_mut().change(edit);
        Self::publish(this);
        result
    }

    /// Queues what the last edit changed, and drops the marks of segments that
    /// are gone. That can't wait for the signals: a later edit may have reused
    /// the numbers by then.
    fn queue_changes(&mut self) {
        for change in self.graph.take_changes() {
            match change {
                Change::Removed(n) | Change::Split { old: n, .. } => {
                    self.protected.remove(&n);
                }
                Change::Replaced => self.protected.clear(),
                Change::Added(_) | Change::ElevationChanged(_) => {}
            }
            self.undelivered.push_back(change);
        }
    }

    /// Sends the signals for all changes so far. If called from a handler, it
    /// leaves them to the delivery that is running. Nothing may have borrowed
    /// the graph, since handlers use it.
    pub(crate) fn publish(mut this: Gd<Self>) {
        {
            let mut this = this.bind_mut();
            this.queue_changes();
            if this.delivering {
                return;
            }
            this.delivering = true;
        }
        let mut delivery = Delivery(this);
        loop {
            // On its own line, so that the borrow ends before the signal.
            let next = delivery.0.bind_mut().undelivered.pop_front();
            let Some(change) = next else {
                break;
            };
            send(&delivery.0, change);
        }
    }
}

fn send(graph: &Gd<TrackGraphRust>, change: Change) {
    let mut signals = graph.signals();
    match change {
        Change::Added(n) => signals.segment_added().emit(n),
        Change::Removed(n) => signals.segment_removed().emit(n),
        Change::Split {
            old,
            t,
            first,
            second,
            joint,
        } => signals.segment_split().emit(old, first, second, joint, t),
        Change::ElevationChanged(n) => signals.segment_elevation_changed().emit(n),
        Change::Replaced => signals.graph_replaced().emit(),
    }
}
