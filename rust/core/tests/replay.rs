//! Replays what the TypeScript code did, as recorded by rust/tests/record.ts.
use serde::{de::DeserializeOwned, Deserialize};
use track_layout_core::{Bounds, Curve, Point, SpatialIndex, Store};

#[derive(Deserialize)]
struct Curves {
    curves: Vec<CurveRecord>,
    pairs: Vec<PairRecord>,
}

/// `split`, `bounds` and `curvature` are null where TypeScript throws.
#[derive(Deserialize)]
struct CurveRecord {
    points: Vec<Point>,
    at: [Point; 3],
    derivative: [Point; 3],
    length: f64,
    split: Option<[Vec<Point>; 2]>,
    bounds: Option<[Point; 2]>,
    // A null entry is NaN, which JSON can't hold.
    curvature: Option<[Option<f64>; 3]>,
}

#[derive(Deserialize)]
struct PairRecord {
    a: Vec<Point>,
    b: Vec<Point>,
    hits: Vec<(f64, f64)>,
}

#[derive(Deserialize)]
struct Storage {
    stores: Vec<Vec<StoreStep>>,
    indexes: Vec<Vec<IndexStep>>,
}

/// `listing` is every (number, value) in order, after the step.
#[derive(Deserialize)]
struct StoreStep {
    op: String,
    n: u32,
    ok: bool,
    listing: Vec<(u32, usize)>,
}

/// `found` and `all` are searches made after the step.
#[derive(Deserialize)]
struct IndexStep {
    op: String,
    item: u32,
    bounds: [f64; 4],
    ok: bool,
    area: [f64; 4],
    found: Vec<u32>,
    all: Vec<u32>,
}

fn rectangle([min_x, min_y, max_x, max_y]: [f64; 4]) -> Bounds {
    Bounds {
        min: [min_x, min_y],
        max: [max_x, max_y],
    }
}

fn load<T: DeserializeOwned>(name: &str) -> T {
    let path = format!("{}/tests/records/{name}", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("{path}: {e}; run `bun rust/tests/generate.ts` first"));
    serde_json::from_str(&text).unwrap()
}

#[track_caller]
fn close(actual: f64, expected: f64, what: &str) {
    let tolerance = f64::max(1e-8, 1e-12 * expected.abs());
    assert!(
        (actual - expected).abs() <= tolerance,
        "{what}: {actual} != {expected}"
    );
}

#[track_caller]
fn close_points(actual: &[Point], expected: &[Point], what: &str) {
    assert_eq!(actual.len(), expected.len(), "{what}: count");
    for (a, e) in actual.iter().zip(expected) {
        close(a[0], e[0], what);
        close(a[1], e[1], what);
    }
}

#[test]
fn curves_match_typescript() {
    let records: Curves = load("curves.json");
    assert_eq!((records.curves.len(), records.pairs.len()), (60, 60));

    for (i, record) in records.curves.iter().enumerate() {
        let curve = Curve::new(&record.points).unwrap();
        close(curve.length(), record.length, &format!("curve {i} length"));
        for (k, t) in [0.0, 0.37, 1.0].into_iter().enumerate() {
            let what = format!("curve {i} at t={t}");
            close_points(&[curve.at(t)], &[record.at[k]], &what);
            close_points(&[curve.derivative(t)], &[record.derivative[k]], &what);
            if let Some(curvature) = record.curvature {
                match curvature[k] {
                    Some(expected) => close(curve.curvature(t), expected, &what),
                    None => assert!(curve.curvature(t).is_nan(), "{what}: not NaN"),
                }
            }
        }
        if let Some([first, second]) = &record.split {
            let (a, b) = curve.split(0.3);
            close_points(a.points(), first, &format!("curve {i} first half"));
            close_points(b.points(), second, &format!("curve {i} second half"));
        }
        if let Some(expected) = record.bounds {
            let bounds = curve.bounds();
            close_points(
                &[bounds.min, bounds.max],
                &expected,
                &format!("curve {i} bounds"),
            );
        }
    }

    for (i, pair) in records.pairs.iter().enumerate() {
        let a = Curve::new(&pair.a).unwrap();
        let b = Curve::new(&pair.b).unwrap();
        let hits = a.intersections(&b);
        assert_eq!(
            hits.len(),
            pair.hits.len(),
            "pair {i}: {hits:?} != {:?}",
            pair.hits
        );
        for (hit, expected) in hits.iter().zip(&pair.hits) {
            assert!(
                (hit.0 - expected.0).abs() <= 1e-9 && (hit.1 - expected.1).abs() <= 1e-9,
                "pair {i}: {hit:?} != {expected:?}"
            );
        }
    }
}

#[test]
fn storage_matches_typescript() {
    let records: Storage = load("storage.json");
    assert_eq!((records.stores.len(), records.indexes.len()), (20, 20));

    for (i, script) in records.stores.iter().enumerate() {
        assert_eq!(script.len(), 200);
        let mut store = Store::new(10);
        for (step, record) in script.iter().enumerate() {
            let what = format!("store {i} step {step}");
            match record.op.as_str() {
                "insert" => assert_eq!(store.insert(step), record.n, "{what}"),
                "insertAt" => {
                    let inserted = store.insert_with_number(record.n, step);
                    assert_eq!(inserted.is_ok(), record.ok, "{what}");
                }
                "remove" => assert_eq!(store.remove(record.n).is_some(), record.ok, "{what}"),
                op => panic!("{what}: unknown operation {op}"),
            }
            let listing: Vec<(u32, usize)> = store
                .numbers()
                .into_iter()
                .map(|n| (n, *store.get(n).unwrap()))
                .collect();
            assert_eq!(listing, record.listing, "{what}");
        }
    }

    for (i, script) in records.indexes.iter().enumerate() {
        assert_eq!(script.len(), 200);
        let mut index = SpatialIndex::new();
        for (step, record) in script.iter().enumerate() {
            let what = format!("index {i} step {step}");
            let bounds = rectangle(record.bounds);
            match record.op.as_str() {
                "insert" => index.insert(bounds, record.item),
                "remove" => assert_eq!(index.remove(bounds, record.item), record.ok, "{what}"),
                op => panic!("{what}: unknown operation {op}"),
            }
            assert_eq!(index.search(rectangle(record.area)), record.found, "{what}");
            let everything = rectangle([-1e9, -1e9, 1e9, 1e9]);
            assert_eq!(index.search(everything), record.all, "{what}");
        }
    }
}
