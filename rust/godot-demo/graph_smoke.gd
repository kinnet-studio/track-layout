extends RefCounted

const GAUGE := 1.067

static func run() -> Array[String]:
	var failures: Array[String] = []
	edits_and_reads(failures)
	refusals(failures)
	settings(failures)
	snapping(failures)
	saves(failures)
	split_signals(failures)
	clear_while_delivering(failures)
	protection(failures)
	handlers_that_let_go(failures)
	return failures

static func check(failures: Array[String], label: String, actual: Variant, expected: Variant) -> void:
	if typeof(actual) != typeof(expected) or actual != expected:
		failures.append("%s: got %s, expected %s" % [label, actual, expected])

static func refusal(reason: String) -> Dictionary:
	return {"ok": false, "reason": reason}

## Flat track along the x axis with a joint at each of `xs`.
static func line(xs: Array[float]) -> TrackGraphRust:
	var graph := TrackGraphRust.new()
	add_line(graph, xs)
	return graph

static func add_line(graph: TrackGraphRust, xs: Array[float], y := 0.0) -> void:
	var previous := -1
	for i in xs.size():
		var joint: int = graph.create_joint(xs[i], y, 1, 0, 0).joint
		if previous >= 0:
			graph.connect_joints(previous, joint, PackedFloat64Array([(xs[i - 1] + xs[i]) / 2, y]), GAUGE)
		previous = joint

## Lists every signal in the order it arrives.
static func record(graph: TrackGraphRust) -> Array:
	var events := []
	graph.segment_added.connect(func(n: int): events.append(["added", n]))
	graph.segment_removed.connect(func(n: int): events.append(["removed", n]))
	graph.segment_split.connect(func(old: int, first: int, second: int, joint: int, t: float):
		events.append(["split", old, first, second, joint, t]))
	graph.segment_elevation_changed.connect(func(n: int): events.append(["height", n]))
	graph.graph_replaced.connect(func(): events.append(["replaced"]))
	return events

static func edits_and_reads(failures: Array[String]) -> void:
	var graph := TrackGraphRust.new()
	var events := record(graph)
	check(failures, "first joint", graph.create_joint(0, 0, 1, 0, 0), {"ok": true, "joint": 0})
	check(failures, "second joint", graph.create_joint(100, 0, 1, 0, 0), {"ok": true, "joint": 1})
	check(failures, "connect", graph.connect_joints(0, 1, PackedFloat64Array([50, 0]), GAUGE), {"ok": true, "segment": 0})
	check(failures, "joint", graph.get_joint(0), {
		"x": 0.0, "y": 0.0, "tangent_x": 1.0, "tangent_y": 0.0, "elevation": 0.0,
		"connections": {1: 0}, "along": PackedInt64Array([1]), "against": PackedInt64Array(),
	})
	var segment := {
		"controls": PackedFloat64Array([0, 0, 50, 0, 100, 0]), "start": 0, "end": 1,
		"from": 0.0, "to": 0.0, "gauge": GAUGE, "splits": PackedFloat64Array(),
		"style": {"trackStyle": "ballasted", "electrified": false, "bed": false},
	}
	check(failures, "segment", graph.get_segment(0), segment)
	check(failures, "raise", graph.set_joint_elevation(1, 2.5), {"ok": true})
	check(failures, "raised segment", graph.get_segment(0).to, 2.5)
	check(failures, "raised joint", graph.get_joint(1).elevation, 2.5)
	graph.set_joint_elevation(1, 0)
	check(failures, "split", graph.split_segment(0, 0.5), {"ok": true, "joint": 2, "first": 1, "second": 2})
	var joints := graph.joint_numbers()
	joints.sort()
	check(failures, "joint numbers", joints, PackedInt64Array([0, 1, 2]))
	var segments := graph.segment_numbers()
	segments.sort()
	check(failures, "segment numbers", segments, PackedInt64Array([1, 2]))
	check(failures, "remove", graph.remove_segment(1), {"ok": true})
	check(failures, "removed segment", graph.get_segment(1), {})
	check(failures, "removed joint", graph.get_joint(0), {})
	graph.clear()
	check(failures, "cleared", graph.joint_numbers().size() + graph.segment_numbers().size(), 0)
	check(failures, "events", events, [
		["added", 0], ["height", 0], ["height", 0], ["split", 0, 1, 2, 2, 0.5], ["removed", 1], ["replaced"],
	])

static func refusals(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0])
	var events := record(graph)
	var middle := PackedFloat64Array([50, 0])
	check(failures, "joined twice", graph.connect_joints(0, 1, middle, GAUGE), refusal("alreadyJoined"))
	check(failures, "too high", graph.create_joint(0, 9, 1, 0, 201), refusal("outOfRange"))
	for n: int in [-1, 77, 1 << 32, -(1 << 32), 9223372036854775807]:
		check(failures, "connect to %d" % n, graph.connect_joints(0, n, middle, GAUGE), refusal("unknownJoint"))
		check(failures, "raise %d" % n, graph.set_joint_elevation(n, 1), refusal("unknownJoint"))
		check(failures, "split %d" % n, graph.split_segment(n, 0.5), refusal("unknownSegment"))
		check(failures, "remove %d" % n, graph.remove_segment(n), refusal("unknownSegment"))
		check(failures, "joint %d" % n, graph.get_joint(n), {})
		check(failures, "segment %d" % n, graph.get_segment(n), {})
		check(failures, "crossings of %d" % n, graph.crossings(n).size(), 0)
		graph.set_segment_protected(n, true)
	check(failures, "events after refusals", events, [])

static func settings(failures: Array[String]) -> void:
	var graph := TrackGraphRust.new()
	check(failures, "default snap distance", graph.snap_distance, 0.0)
	check(failures, "default projection buffer", graph.projection_buffer, 0.5)
	graph.snap_distance = -3
	check(failures, "negative snap distance", graph.snap_distance, 0.0)
	graph.projection_buffer = -3
	check(failures, "negative projection buffer", graph.projection_buffer, 0.0)
	graph.projection_buffer = 0.75
	check(failures, "projection buffer", graph.projection_buffer, 0.75)
	check(failures, "default style", graph.new_segment_style, {"trackStyle": "ballasted", "electrified": false, "bed": false})

	# A parsed save has a float for every number.
	graph.new_segment_style = {
		"trackStyle": "slab", "electrified": true, "catenarySide": -1.0, "bed": true, "bedWidth": 45,
		"lineStyle": {"preset": "bridge", "pattern": "dashed", "color": 255.0, "width": 2},
	}
	var style := {
		"trackStyle": "slab", "electrified": true, "catenarySide": -1, "bed": true, "bedWidth": 45.0,
		"lineStyle": {"preset": "bridge", "pattern": "dashed", "color": 255, "width": 2.0},
	}
	check(failures, "style", graph.new_segment_style, style)
	add_line(graph, [0.0, 100.0])
	check(failures, "laid style", graph.get_segment(0).style, style)

	graph.new_segment_style = {
		"trackStyle": 5, "electrified": "yes", "catenarySide": 0.5, "bed": true, "bedWidth": 0.2, 7: null,
		"lineStyle": {"preset": "nope", "pattern": [], "color": -1, "width": 99, "other": 1},
	}
	check(failures, "style with wrong values", graph.new_segment_style, {
		"trackStyle": "ballasted", "electrified": false, "bed": true, "bedWidth": 1.0, "lineStyle": {"width": 8.0},
	})
	for side: int in [0, 5, -2]:
		graph.new_segment_style = {"trackStyle": "banana", "catenarySide": side}
		check(failures, "unknown track style and side %d" % side, graph.new_segment_style, {"trackStyle": "ballasted", "electrified": false, "bed": false})
	graph.new_segment_style = {"trackStyle": "ballasted", "catenarySide": 1}
	check(failures, "known track style and side", graph.new_segment_style, {"trackStyle": "ballasted", "electrified": false, "bed": false, "catenarySide": 1})
	graph.new_segment_style = {"bed": 1, "bedWidth": 9.0, "lineStyle": "bridge"}
	check(failures, "style without a bed", graph.new_segment_style, {"trackStyle": "ballasted", "electrified": false, "bed": false})

static func snapping(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0])
	check(failures, "nothing there", graph.project(50, 500), {"hit": ""})
	check(failures, "joint hit", graph.project(0.1, 0.1), {
		"hit": "joint", "joint": 0, "x": 0.0, "y": 0.0, "tangent_x": 1.0, "tangent_y": 0.0,
		"curvature": 0.0, "track_end": true,
	})
	var on := graph.project(25, 0.1)
	check(failures, "curve hit", on.hit, "curve")
	check(failures, "curve hit fields", on.keys(), [
		"hit", "segment", "t", "x", "y", "tangent_x", "tangent_y", "curvature", "elevation", "sloped",
	])
	check(failures, "curve hit place", absf(on.x - 25) < 0.01 and absf(on.y) < 0.01 and absf(on.t - 0.25) < 0.001, true)
	var beside := graph.project(25, 1)
	check(failures, "edge hit", beside.hit, "edge")
	check(failures, "edge hit place", absf(beside.y - GAUGE) < 0.01, true)
	graph.snap_distance = 20
	check(failures, "snap distance", graph.snap_distance, 20.0)
	check(failures, "far curve hit", graph.project(50, 15).hit, "curve")

	var a: int = graph.create_joint(50, -50, 0, 1, 0).joint
	var b: int = graph.create_joint(50, 50, 0, 1, 0).joint
	graph.connect_joints(a, b, PackedFloat64Array([50, 0]), GAUGE)
	var crossings: Array[Dictionary] = graph.crossings(0)
	check(failures, "crossing count", crossings.size(), 1)
	if crossings.size() == 1:
		check(failures, "crossing fields", crossings[0].keys(), ["other", "t", "other_t"])
		check(failures, "crossing", crossings[0].other == 1 and absf(crossings[0].t - 0.5) < 1e-6 and absf(crossings[0].other_t - 0.5) < 1e-6, true)

static func saves(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0, 250.0])
	graph.split_segment(0, 0.3)
	graph.set_joint_elevation(2, 1.25)
	var saved := graph.save_json()
	var other := line([0.0, 10.0])
	var events := record(other)
	check(failures, "load", other.load_json(saved), {"ok": true})
	check(failures, "saved again", JSON.parse_string(other.save_json()), JSON.parse_string(saved))
	check(failures, "loaded numbers", other.segment_numbers(), graph.segment_numbers())
	check(failures, "events of a load", events, [["replaced"]])
	check(failures, "bad save", other.load_json("{"), {"ok": false, "reason": "badSave", "message": "Data must be valid JSON"})
	check(failures, "graph after a bad save", JSON.parse_string(other.save_json()), JSON.parse_string(saved))
	check(failures, "events of a bad save", events.size(), 1)

static func split_signals(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0])
	# A handler that held the graph itself would keep it alive for ever.
	var weak: WeakRef = weakref(graph)
	var events := []
	graph.segment_split.connect(func(_old: int, first: int, _second: int, _joint: int, _t: float):
		check(failures, "remove in a handler", weak.get_ref().remove_segment(first), {"ok": true})
		check(failures, "graph in a handler", weak.get_ref().get_segment(first), {})
		events.append("split, first handler"))
	graph.segment_removed.connect(func(n: int): events.append("removed %d" % n))
	graph.segment_split.connect(func(_old: int, _first: int, _second: int, _joint: int, _t: float):
		events.append("split, second handler"))
	graph.split_segment(0, 0.5)
	check(failures, "edit in a split handler", events, ["split, first handler", "split, second handler", "removed 1"])

static func clear_while_delivering(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0, 200.0])
	var weak: WeakRef = weakref(graph)
	graph.segment_elevation_changed.connect(func(_n: int):
		weak.get_ref().clear()
		# Track with a number that a queued signal is still about.
		add_line(weak.get_ref(), [0.0, 50.0])
		weak.get_ref().set_segment_protected(0, true), CONNECT_ONE_SHOT)
	var events := record(graph)
	check(failures, "raise and clear", graph.set_joint_elevation(1, 3), {"ok": true})
	check(failures, "events of a clear in a handler", events, [["height", 0], ["height", 1], ["replaced"], ["added", 0]])
	check(failures, "protection given in a handler", graph.remove_segment(0), refusal("protectedSegment"))

	var other := line([0.0, 100.0, 200.0])
	var other_weak: WeakRef = weakref(other)
	other.segment_elevation_changed.connect(func(_n: int): other_weak.get_ref().clear(), CONNECT_ONE_SHOT)
	var other_events := record(other)
	other.set_joint_elevation(1, 3)
	check(failures, "graph_replaced comes last", other_events, [["height", 0], ["height", 1], ["replaced"]])

static func protection(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0])
	var saved := graph.save_json()
	graph.set_segment_protected(0, true)
	check(failures, "remove protected", graph.remove_segment(0), refusal("protectedSegment"))
	check(failures, "split protected", graph.split_segment(0, 0.5), refusal("protectedSegment"))
	check(failures, "raise protected", graph.set_joint_elevation(0, 1), refusal("protectedSegment"))
	graph.load_json("{}")
	check(failures, "protected after a bad save", graph.remove_segment(0), refusal("protectedSegment"))
	graph.load_json(saved)
	check(failures, "free after a load", graph.set_joint_elevation(0, 0.5), {"ok": true})
	graph.set_segment_protected(0, true)
	graph.set_segment_protected(0, false)
	check(failures, "free again", graph.remove_segment(0), {"ok": true})

	graph.clear()
	graph.set_segment_protected(0, true)
	add_line(graph, [0.0, 100.0])
	check(failures, "an unknown number is not protected", graph.set_joint_elevation(0, 1), {"ok": true})
	graph.set_segment_protected(0, true)
	graph.clear()
	add_line(graph, [0.0, 100.0])
	check(failures, "free after a clear", graph.remove_segment(0), {"ok": true})

static func handlers_that_let_go(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0, 200.0])
	var node := Node.new()
	node.set_meta("graph", weakref(graph))
	graph.segment_elevation_changed.connect(func(_n: int): node.free(), CONNECT_ONE_SHOT)
	var events := record(graph)
	graph.set_joint_elevation(1, 3)
	graph.set_joint_elevation(1, 4)
	check(failures, "events after a handler freed an object", events, [["height", 0], ["height", 1], ["height", 0], ["height", 1]])

	var holder := [line([0.0, 100.0, 200.0])]
	var weak: WeakRef = weakref(holder[0])
	var last := []
	holder[0].segment_elevation_changed.connect(func(n: int):
		last.append(n)
		holder.clear())
	# A Callable doesn't keep its object alive, so the holder has the only reference.
	var edit := Callable(holder[0], "set_joint_elevation")
	check(failures, "edit that loses the graph", edit.call(1, 3), {"ok": true})
	check(failures, "signals of a lost graph", last, [0, 1])
	check(failures, "lost graph is freed", weak.get_ref() == null, true)
