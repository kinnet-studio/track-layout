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
	airfield(failures)
	laying_refusals(failures)
	laying_settings(failures)
	laying_without_a_graph(failures)
	laying_in_handlers(failures)
	connecting_curves(failures)
	readme_example(failures)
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

## Hovers both ends and commits, as a player's two clicks do.
static func lay(laying: TrackLayingRust, from_x: float, from_y: float, to_x: float, to_y: float) -> Dictionary:
	laying.hover_start(from_x, from_y)
	laying.hover_end(to_x, to_y)
	return laying.commit()

## Pavement widths by segment number, kept right as the graph changes.
static func pavement_widths(graph: TrackGraphRust) -> Dictionary:
	var widths := {}
	graph.segment_split.connect(func(old: int, first: int, second: int, _joint: int, _t: float):
		if not widths.has(old):
			return
		# A half can have the old number, so take the width out first.
		var width: float = widths[old]
		widths.erase(old)
		widths[first] = width
		widths[second] = width)
	graph.segment_removed.connect(func(segment: int): widths.erase(segment))
	graph.graph_replaced.connect(func(): widths.clear())
	return widths

static func airfield(failures: Array[String]) -> void:
	var graph := TrackGraphRust.new()
	graph.snap_distance = 20
	var laying := TrackLayingRust.for_graph(graph)
	var widths := pavement_widths(graph)
	var events := record(graph)

	check(failures, "runway start", laying.hover_start(0, 0), {"ok": true, "end": {"type": "free", "x": 0.0, "y": 0.0, "elevation": 0.0}})
	check(failures, "preview before an end", laying.get_preview(), {})
	check(failures, "runway end", laying.hover_end(3000, 0), {"ok": true, "end": {"type": "free", "x": 3000.0, "y": 0.0, "elevation": 0.0}})
	check(failures, "runway preview", laying.get_preview(), {
		"controls": PackedFloat64Array([0, 0, 1500, 0, 3000, 0]), "reversed": false, "from": 0.0, "to": 0.0, "gradient": 0.0,
		"start": {"type": "free", "x": 0.0, "y": 0.0, "elevation": 0.0},
		"end": {"type": "free", "x": 3000.0, "y": 0.0, "elevation": 0.0},
	})
	var runway := laying.commit()
	check(failures, "runway", runway, {"ok": true, "segment": 0, "start_joint": 0, "end_joint": 1, "x": 3000.0, "y": 0.0})
	check(failures, "preview after a commit", laying.get_preview(), {})
	widths[runway.segment] = 45.0

	var branch: Dictionary = laying.hover_start(1500.4, 12).end
	check(failures, "branch fields", branch.keys(), ["type", "x", "y", "elevation", "segment", "t"])
	check(failures, "branch type", branch.type, "branchCurve")
	check(failures, "branch place", absf(branch.x - 1500.4) < 0.01 and absf(branch.y) < 0.01, true)
	laying.hover_end(1700, -300)
	var preview := laying.get_preview()
	check(failures, "branch in the preview", preview.start, branch)
	var turnoff := laying.commit()
	check(failures, "turnoff", turnoff.ok, true)
	var controls: PackedFloat64Array = graph.get_segment(turnoff.segment).controls
	check(failures, "turnoff as previewed", controls, preview.controls)
	widths[turnoff.segment] = 23.0

	var track_end: Dictionary = laying.hover_start(turnoff.x, turnoff.y).end
	check(failures, "track end", track_end, {"type": "trackEnd", "x": 1700.0, "y": -300.0, "elevation": 0.0, "joint": turnoff.end_joint})
	laying.hover_end(1750, -900)
	var extension := laying.commit()
	check(failures, "extension", extension.ok, true)
	check(failures, "extension start", extension.start_joint, turnoff.end_joint)
	widths[extension.segment] = 23.0

	var second := lay(laying, 1400, -600, 2100, -600)
	check(failures, "second taxiway", second.ok, true)
	widths[second.segment] = 15.0
	var crossings: Array[Dictionary] = graph.crossings(second.segment)
	check(failures, "crossing count", crossings.size(), 1)
	if crossings.size() == 1:
		check(failures, "crossed taxiway", crossings[0].other, extension.segment)

	var before := graph.segment_numbers().size()
	check(failures, "curve start", laying.hover_start(1710, -450).end.type, "branchCurve")
	check(failures, "curve end", laying.hover_end(1950, -600).end.type, "branchCurve")
	var curve := laying.commit()
	check(failures, "connecting curve", curve.ok, true)
	check(failures, "segments after two splits", graph.segment_numbers().size(), before + 3)
	widths[curve.segment] = 18.0

	# By now the graph is short of unused numbers, so the second of these gives
	# half of the runway the number of the whole.
	var west := lay(laying, 700, 0, 850, 300)
	widths[west.segment] = 30.0
	var east := lay(laying, 2300, 0, 2450, 300)
	widths[east.segment] = 30.0

	# The halves that still cross. A crossing joins nothing.
	var first_taxiway: int = graph.project(1735, -750).segment
	var second_taxiway: int = graph.project(1500, -600).segment
	var others := []
	for crossing in graph.crossings(second_taxiway):
		others.append(crossing.other)
	check(failures, "crossing after the splits", others, [first_taxiway])

	var track := TrackLayoutRust.new()
	for n in graph.segment_numbers():
		var samples := track.sample_centerline(graph.get_segment(n).controls, 5.0)
		check(failures, "samples of segment %d" % n, samples.size() > 2, true)

	var expected := {
		graph.project(350, 0).segment: 45.0, graph.project(1100, 0).segment: 45.0,
		graph.project(1900, 0).segment: 45.0, graph.project(2650, 0).segment: 45.0,
		turnoff.segment: 23.0, graph.project(1705, -370).segment: 23.0, first_taxiway: 23.0,
		second_taxiway: 15.0, graph.project(2050, -600).segment: 15.0,
		curve.segment: 18.0, west.segment: 30.0, east.segment: 30.0,
	}
	check(failures, "every segment has its own point", expected.size(), graph.segment_numbers().size())
	check(failures, "widths after the splits", widths, expected)
	var splits := events.filter(func(event: Array): return event[0] == "split")
	check(failures, "split count", splits.size(), 5)
	check(failures, "a half reuses a number", splits.any(func(event: Array): return event[1] in [event[2], event[3]]), true)

	var saved := graph.save_json()
	var loaded := TrackGraphRust.new()
	check(failures, "load airfield", loaded.load_json(saved), {"ok": true})
	check(failures, "airfield joints", loaded.joint_numbers(), graph.joint_numbers())
	check(failures, "airfield segments", loaded.segment_numbers(), graph.segment_numbers())
	check(failures, "airfield saved again", JSON.parse_string(loaded.save_json()), JSON.parse_string(saved))

	check(failures, "double commit", laying.commit(), refusal("incomplete"))
	check(failures, "start and end on one joint", lay(laying, 0, 0, 5, 5), refusal("sameEnds"))
	graph.set_segment_protected(first_taxiway, true)
	check(failures, "branch off protected track", lay(laying, 1735, -750, 2000, -900), refusal("protectedSegment"))
	check(failures, "airfield after refusals", graph.save_json(), saved)
	laying.hover_start(350, 0)
	laying.hover_end(500, 300)
	graph.clear()
	check(failures, "commit after a clear", laying.commit(), refusal("staleHover"))
	check(failures, "nothing laid after a clear", graph.joint_numbers().size(), 0)
	check(failures, "widths after a clear", widths, {})

static func laying_refusals(failures: Array[String]) -> void:
	var laying := TrackLayingRust.for_graph(TrackGraphRust.new())
	check(failures, "end before a start", laying.hover_end(5, 5), refusal("incomplete"))
	check(failures, "commit before a start", laying.commit(), refusal("incomplete"))
	laying.hover_start(0, 0)
	laying.hover_end(100, 0)
	var preview := laying.get_preview()
	Engine.print_error_messages = false
	for bad: float in [NAN, INF, -INF, 1e300]:
		check(failures, "start at %f" % bad, laying.hover_start(bad, 0), refusal("badValue"))
		check(failures, "end at %f" % bad, laying.hover_end(0, bad), refusal("badValue"))
	Engine.print_error_messages = true
	check(failures, "preview after bad hovers", laying.get_preview(), preview)
	laying.cancel()
	check(failures, "preview after a cancel", laying.get_preview(), {})
	check(failures, "commit after a cancel", laying.commit(), refusal("incomplete"))
	laying.hover_start(0, 0)
	laying.hover_end(0.005, 0)
	check(failures, "gradient of a very short preview", laying.get_preview().gradient, null)

static func laying_settings(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0])
	var laying := TrackLayingRust.for_graph(graph)
	var defaults := {"tension": 1.0, "straight_line": false, "gauge": GAUGE, "elevation": 0.0, "elevation_step": 1.0}
	for property: String in defaults:
		check(failures, "default " + property, laying.get(property), defaults[property])
	var values := {"tension": 1.5, "straight_line": true, "gauge": 1.435, "elevation": 2.5, "elevation_step": 0.25}
	for property: String in values:
		laying.set(property, values[property])
		check(failures, property, laying.get(property), values[property])
	Engine.print_error_messages = false
	for bad: float in [NAN, INF, -INF]:
		for property: String in ["tension", "gauge", "elevation", "elevation_step"]:
			laying.set(property, bad)
	laying.gauge = 0
	laying.elevation_step = 0
	Engine.print_error_messages = true
	for property: String in values:
		check(failures, "%s after bad values" % property, laying.get(property), values[property])

	check(failures, "wrong gauge", lay(laying, 100, 0, 200, 0), refusal("gaugeMismatch"))
	laying.gauge = GAUGE
	laying.hover_start(300, 0)
	laying.hover_end(400, 0)
	laying.raise()
	var preview := laying.get_preview()
	check(failures, "raised end", [preview.from, preview.to, preview.end.elevation], [2.5, 2.75, 2.75])
	check(failures, "gradient", absf(preview.gradient - 0.25) < 1e-9, true)
	laying.lower()
	laying.lower()
	check(failures, "lowered end", laying.get_preview().to, 2.25)
	var laid := laying.commit()
	check(failures, "laid heights", [graph.get_segment(laid.segment).from, graph.get_segment(laid.segment).to], [2.5, 2.25])

	laying.straight_line = false
	laying.elevation = 0
	check(failures, "beside track", laying.hover_start(50, 1.2).end.type, "besideTrack")
	laying.hover_start(50, 0)
	laying.hover_end(80, 40)
	preview = laying.get_preview()
	laying.flip_start_tangent()
	check(failures, "flipped start", laying.get_preview().controls != preview.controls, true)
	laying.hover_start(80, 40)
	laying.hover_end(50, 0)
	preview = laying.get_preview()
	check(failures, "reversed preview", preview.reversed, true)
	laying.flip_end_tangent()
	check(failures, "flipped end", laying.get_preview().controls != preview.controls, true)
	laying.cancel()
	# These flips stay until they are taken back.
	laying.flip_start_tangent()
	laying.flip_end_tangent()
	check(failures, "extension along the line", lay(laying, 100, 0, 200, 0).ok, true)
	check(failures, "branch joint", laying.hover_start(100, 0).end, {"type": "branchJoint", "x": 100.0, "y": 0.0, "elevation": 0.0, "joint": 1})

	# The end of track that faces the start is reached the other way.
	var gap := line([0.0, 100.0])
	add_line(gap, [200.0, 300.0])
	laying = TrackLayingRust.for_graph(gap)
	check(failures, "to a facing track end", lay(laying, 100, 0, 200, 0), refusal("extendAngle"))
	laying.hover_start(100, 0)
	laying.hover_end(200, 0)
	laying.flip_end_tangent()
	check(failures, "to a facing track end, flipped", laying.commit().ok, true)

static func laying_without_a_graph(failures: Array[String]) -> void:
	for laying: TrackLayingRust in [TrackLayingRust.new(), TrackLayingRust.for_graph(null)]:
		check(failures, "start without a graph", laying.hover_start(0, 0), refusal("noGraph"))
		check(failures, "end without a graph", laying.hover_end(9, 0), refusal("noGraph"))
		check(failures, "commit without a graph", laying.commit(), refusal("noGraph"))
		check(failures, "preview without a graph", laying.get_preview(), {})
		laying.raise()
		laying.lower()
		laying.flip_start_tangent()
		laying.flip_end_tangent()
		laying.cancel()

static func laying_in_handlers(failures: Array[String]) -> void:
	var graph := line([0.0, 100.0])
	var laying := TrackLayingRust.for_graph(graph)
	var weak: WeakRef = weakref(laying)
	var replies := []
	graph.segment_split.connect(func(_old: int, _first: int, _second: int, _joint: int, _t: float):
		var tool: TrackLayingRust = weak.get_ref()
		replies.append(tool.commit())
		tool.hover_start(0, 500)
		tool.hover_end(100, 500)
		replies.append(tool.get_preview().is_empty())
		tool.raise()
		tool.cancel()
		replies.append(tool.get_preview().is_empty())
		tool.elevation = 0
		replies.append(lay(tool, 0, 500, 100, 500).ok), CONNECT_ONE_SHOT)
	var events := record(graph)
	var laid := lay(laying, 50, 0, 80, 40)
	check(failures, "commit with a busy handler", laid.ok, true)
	check(failures, "laying in a handler", replies, [refusal("incomplete"), false, true, true])
	check(failures, "events of laying in a handler", events.map(func(event: Array): return event[0]), ["split", "added", "added"])
	check(failures, "own track comes first", events[1][1], laid.segment)

	graph.clear()
	add_line(graph, [0.0, 100.0])
	events.clear()
	var weak_graph: WeakRef = weakref(graph)
	graph.segment_split.connect(func(_old: int, _first: int, _second: int, _joint: int, _t: float):
		var tool: TrackLayingRust = weak.get_ref()
		tool.hover_start(0, 900)
		tool.hover_end(100, 900)
		weak_graph.get_ref().clear(), CONNECT_ONE_SHOT)
	check(failures, "commit with a clear in a handler", lay(laying, 50, 0, 80, 40).ok, true)
	check(failures, "events of a clear in a commit", events.map(func(event: Array): return event[0]), ["split", "added", "replaced"])
	check(failures, "graph after a clear in a commit", graph.segment_numbers().size(), 0)
	check(failures, "commit of a hover from a handler", laying.commit().ok, true)

	# The tool is dropped in the middle of its own commit.
	var holder := [TrackLayingRust.for_graph(graph)]
	var weak_tool: WeakRef = weakref(holder[0])
	graph.segment_added.connect(func(_n: int): holder.clear(), CONNECT_ONE_SHOT)
	holder[0].hover_start(0, 1200)
	holder[0].hover_end(100, 1200)
	var commit := Callable(holder[0], "commit")
	check(failures, "commit that loses the tool", commit.call().ok, true)
	check(failures, "lost tool is freed", weak_tool.get_ref() == null, true)

# `pavement_widths` above and the two functions below are copied into
# rust/README.md.

## Calls `laying.get_preview` or `laying.commit` with the end turned round if
## that makes a gentler curve, then turns it back. Copied into rust/README.md.
static func with_gentler_end(laying: TrackLayingRust, action: Callable) -> Dictionary:
	var plain := laying.get_preview()
	# Anywhere else the tool chooses the end's direction itself.
	if plain.is_empty() or plain.start.type == "free" or plain.end.type in ["free", "trackEnd"]:
		return action.call()
	laying.flip_end_tangent()
	var turned := laying.get_preview()
	var gentler := not turned.is_empty() and sharpest_bend(turned.controls) < sharpest_bend(plain.controls)
	if not gentler:
		laying.flip_end_tangent()
	var result: Dictionary = action.call()
	# The flip outlives a commit, so it has to be taken back here.
	if gentler:
		laying.flip_end_tangent()
	return result

static func sharpest_bend(controls: PackedFloat64Array) -> float:
	var places := PackedFloat64Array()
	for i in 101:
		places.append(i / 100.0)
	var points := TrackLayoutRust.new().query_curve(controls, places)
	var sharpest := 0.0
	for i in range(4, points.size(), 6):
		# The curvature is NaN where a curve stops and turns back.
		sharpest = INF if is_nan(points[i]) else maxf(sharpest, absf(points[i]))
	return sharpest

## How far a curve turns in all, in degrees.
static func turning(controls: PackedFloat64Array) -> float:
	var samples := TrackLayoutRust.new().sample_centerline(controls, 0.25)
	var total := 0.0
	var before := Vector2.ZERO
	for i in range(6, samples.size(), 4):
		var step := Vector2(samples[i] - samples[i - 4], samples[i + 1] - samples[i - 3])
		if before != Vector2.ZERO:
			total += absf(before.angle_to(step))
		before = step
	return rad_to_deg(total)

## Curves between two taxiways, in each quadrant and with the one they end on
## drawn either way. Where they cross at a narrow angle, the shorter of the two
## possible curves can be the hairpin.
static func connecting_curves(failures: Array[String]) -> void:
	var hairpins := 0
	for crossing: Array in [[Vector2(0, 1), 95], [Vector2(0.6, 0.8), 140], [Vector2(0.8, 0.6), 160]]:
		var other: Vector2 = crossing[0]
		for drawn: int in [1, -1]:
			for quadrant: Vector2i in [Vector2i(1, 1), Vector2i(1, -1), Vector2i(-1, 1), Vector2i(-1, -1)]:
				var label := "curve to %s in %s, drawn %d: " % [other, quadrant, drawn]
				var graph := TrackGraphRust.new()
				graph.snap_distance = 20
				var laying := TrackLayingRust.for_graph(graph)
				var far := other * 600 * drawn
				lay(laying, -1500, 0, 1500, 0)
				lay(laying, -far.x, -far.y, far.x, far.y)

				var end := other * 100 * quadrant.y
				laying.hover_start(100 * quadrant.x, 0)
				laying.hover_end(end.x, end.y)
				var plain := laying.get_preview()
				if turning(plain.controls) > 180:
					hairpins += 1
				var preview := with_gentler_end(laying, laying.get_preview)
				check(failures, label + "preview is put back", laying.get_preview(), plain)
				var laid := with_gentler_end(laying, laying.commit)
				check(failures, label + "laid", laid.ok, true)
				var controls: PackedFloat64Array = graph.get_segment(laid.segment).controls
				check(failures, label + "as previewed", controls, preview.controls)
				var turned := turning(controls)
				if turned > crossing[1]:
					failures.append("%sturns %.0f degrees" % [label, turned])

				# A flip left on would show in the next curve.
				var fresh := TrackLayingRust.for_graph(graph)
				for tool: TrackLayingRust in [laying, fresh]:
					tool.hover_start(-300 * quadrant.x, 0)
					tool.hover_end(-3 * end.x, -3 * end.y)
				check(failures, label + "nothing left flipped", laying.get_preview(), fresh.get_preview())
	check(failures, "plain previews that are hairpins", hairpins, 12)

## Points to draw each segment with, by segment number.
static func centerlines(graph: TrackGraphRust) -> Dictionary:
	var lines := {}
	var track := TrackLayoutRust.new()
	# A handler that captured `graph` itself would keep it alive for ever.
	var weak: WeakRef = weakref(graph)
	var redraw := func(segment: int):
		# A handler that ran before this one may have removed it.
		var found: Dictionary = weak.get_ref().get_segment(segment)
		if not found.is_empty():
			lines[segment] = track.sample_centerline(found.controls, 5.0)
	graph.segment_added.connect(redraw)
	graph.segment_split.connect(func(old: int, first: int, second: int, _joint: int, _t: float):
		lines.erase(old)
		redraw.call(first)
		redraw.call(second))
	graph.segment_removed.connect(func(segment: int): lines.erase(segment))
	graph.graph_replaced.connect(func():
		lines.clear()
		for segment in weak.get_ref().segment_numbers():
			redraw.call(segment))
	return lines

static func airfield_example() -> Dictionary:
	var graph := TrackGraphRust.new()
	# How near a click must be to snap to a joint or to track, in metres.
	graph.snap_distance = 20
	var widths := pavement_widths(graph)
	var lines := centerlines(graph)
	var laying := TrackLayingRust.for_graph(graph)

	# The runway, as two clicks: a start and an end.
	laying.hover_start(0, 0)
	laying.hover_end(3000, 0)
	var runway := laying.commit()
	if runway.ok:
		widths[runway.segment] = 45.0

	# A taxiway that branches off the runway. The start snaps to the runway,
	# which the commit splits in two.
	laying.hover_start(1500, 5)
	laying.hover_end(1700, -300)
	# Draw this while the player is still aiming.
	var preview := laying.get_preview()
	var aim := PackedFloat64Array()
	if not preview.is_empty():
		aim = TrackLayoutRust.new().sample_centerline(preview.controls, 5.0)
	var taxiway := laying.commit()
	if taxiway.ok:
		widths[taxiway.segment] = 23.0
	else:
		print("Refused: ", taxiway.reason)

	# Save, and load into another graph.
	var saved := graph.save_json()
	var loaded := TrackGraphRust.new()
	var loaded_lines := centerlines(loaded)
	var reply := loaded.load_json(saved)
	if not reply.ok:
		print("Not loaded: ", reply.message)

	return {
		"graph": graph, "widths": widths, "lines": lines, "aim": aim,
		"loaded": loaded, "loaded_lines": loaded_lines,
	}

static func readme_example(failures: Array[String]) -> void:
	var made := airfield_example()
	var graph: TrackGraphRust = made.graph
	var segments := Array(graph.segment_numbers())
	segments.sort()
	check(failures, "example segments", segments.size(), 3)
	for name: String in ["widths", "lines", "loaded_lines"]:
		var keys: Array = made[name].keys()
		keys.sort()
		check(failures, "example " + name, keys, segments)
	var widths: Array = made.widths.values()
	widths.sort()
	check(failures, "example width values", widths, [23.0, 45.0, 45.0])
	check(failures, "example preview", made.aim.size() > 2, true)

	# Track that was never given a width can still be split.
	graph.clear()
	add_line(graph, [0.0, 100.0])
	check(failures, "split without a width", graph.split_segment(0, 0.5).ok, true)
	check(failures, "widths without a width", made.widths, {})

	var weak: WeakRef = weakref(graph)
	graph = null
	made.clear()
	check(failures, "example graph is freed", weak.get_ref() == null, true)
