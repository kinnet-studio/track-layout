//! The R-tree of src/shared/r-tree.ts, ported as it is: the order of search
//! results decides which segment wins a tie, so the tree has to be the same.
use crate::Bounds;

const MAX_ENTRIES: usize = 4;
const MIN_ENTRIES: usize = MAX_ENTRIES.div_ceil(2);

struct Entry {
    bounds: Bounds,
    item: Item,
}

enum Item {
    Segment(u32),
    Child(Node),
}

/// A leaf holds segments, any other node holds children.
struct Node {
    leaf: bool,
    entries: Vec<Entry>,
}

fn union(a: Bounds, b: Bounds) -> Bounds {
    Bounds {
        min: [a.min[0].min(b.min[0]), a.min[1].min(b.min[1])],
        max: [a.max[0].max(b.max[0]), a.max[1].max(b.max[1])],
    }
}

fn area(a: Bounds) -> f64 {
    (a.max[0] - a.min[0]) * (a.max[1] - a.min[1])
}

/// Unlike the area it isn't 0 for a flat box.
fn half_perimeter(a: Bounds) -> f64 {
    a.max[0] - a.min[0] + (a.max[1] - a.min[1])
}

/// By area, then by half the perimeter, which still tells near from far among
/// the flat boxes of straight track along an axis: their areas are all 0.
type SizeDifference = (f64, f64);

/// How much `a` has to grow to hold `b`.
fn growth(a: Bounds, b: Bounds) -> SizeDifference {
    let all = union(a, b);
    (area(all) - area(a), half_perimeter(all) - half_perimeter(a))
}

fn contains(a: Bounds, b: Bounds) -> bool {
    a.min[0] <= b.min[0] && a.min[1] <= b.min[1] && a.max[0] >= b.max[0] && a.max[1] >= b.max[1]
}

impl Node {
    fn empty_leaf() -> Node {
        Node {
            leaf: true,
            entries: Vec::new(),
        }
    }

    /// The box around all entries. The node must have one.
    fn bounds(&self) -> Bounds {
        let first = self.entries[0].bounds;
        self.entries[1..]
            .iter()
            .fold(first, |all, entry| union(all, entry.bounds))
    }

    /// Adds `entry` below this node. A node that overflows keeps part of its
    /// entries and returns the rest as a new sibling.
    fn insert(&mut self, entry: Entry) -> Option<Node> {
        if self.leaf {
            self.entries.push(entry);
        } else {
            let best = self.choose(entry.bounds);
            let best = &mut self.entries[best];
            let Item::Child(child) = &mut best.item else {
                unreachable!("only leaves hold segments");
            };
            let sibling = child.insert(entry);
            best.bounds = child.bounds();
            self.entries.push(Entry::around(sibling?));
        }
        (self.entries.len() > MAX_ENTRIES).then(|| self.split())
    }

    /// The entry that grows least to hold `bounds`, then the smallest.
    fn choose(&self, bounds: Bounds) -> usize {
        let cost = |i: usize| {
            let own = self.entries[i].bounds;
            (growth(own, bounds), area(own))
        };
        let mut best = 0;
        let (mut least, mut smallest) = cost(0);
        for i in 1..self.entries.len() {
            let (growth, size) = cost(i);
            if growth < least || (growth == least && size < smallest) {
                (best, least, smallest) = (i, growth, size);
            }
        }
        best
    }

    /// Splits around the two entries that would waste the most area together.
    fn split(&mut self) -> Node {
        let entries = std::mem::take(&mut self.entries);
        let mut widest = (-1.0, f64::NEG_INFINITY);
        let (mut first, mut second) = (0, 1);
        for i in 0..entries.len() {
            for j in i + 1..entries.len() {
                let (a, b) = (entries[i].bounds, entries[j].bounds);
                let all = union(a, b);
                let waste = (
                    area(all) - area(a) - area(b),
                    half_perimeter(all) - half_perimeter(a) - half_perimeter(b),
                );
                if waste > widest {
                    (widest, first, second) = (waste, i, j);
                }
            }
        }

        let mut entries: Vec<Option<Entry>> = entries.into_iter().map(Some).collect();
        let mut sibling = Node {
            leaf: self.leaf,
            entries: Vec::new(),
        };
        self.entries.extend(entries[first].take());
        sibling.entries.extend(entries[second].take());

        for entry in entries.into_iter().flatten() {
            let (own, other) = (self.bounds(), sibling.bounds());
            let ours = growth(own, entry.bounds);
            let theirs = growth(other, entry.bounds);
            if ours < theirs || (ours == theirs && area(own) <= area(other)) {
                self.entries.push(entry);
            } else {
                sibling.entries.push(entry);
            }
        }
        self.fill_up(&mut sibling);
        sibling.fill_up(self);
        sibling
    }

    /// Takes entries from `source` until this node has the minimum fill, each
    /// time the one it grows least by. Without it, nested or equal boxes all
    /// stay in one group, and every split adds a level with a single child.
    fn fill_up(&mut self, source: &mut Node) {
        while self.entries.len() < MIN_ENTRIES {
            let own = self.bounds();
            let mut best = 0;
            let mut least = growth(own, source.entries[0].bounds);
            for i in 1..source.entries.len() {
                let grown = growth(own, source.entries[i].bounds);
                if grown < least {
                    (best, least) = (i, grown);
                }
            }
            self.entries.push(source.entries.remove(best));
        }
    }

    fn search(&self, bounds: Bounds, found: &mut Vec<u32>) {
        for entry in &self.entries {
            if entry.bounds.overlaps(&bounds) {
                match &entry.item {
                    Item::Segment(segment) => found.push(*segment),
                    Item::Child(child) => child.search(bounds, found),
                }
            }
        }
    }

    /// Removes a segment. A child left under the minimum fill is dissolved:
    /// it leaves this node and its segments go to `orphans`.
    fn remove(&mut self, bounds: Bounds, segment: u32, orphans: &mut Vec<Entry>) -> bool {
        if self.leaf {
            let found = self.entries.iter().position(|entry| {
                matches!(entry.item, Item::Segment(s) if s == segment) && entry.bounds == bounds
            });
            if let Some(i) = found {
                self.entries.remove(i);
            }
            return found.is_some();
        }

        for i in 0..self.entries.len() {
            let entry = &mut self.entries[i];
            if !contains(entry.bounds, bounds) {
                continue;
            }
            let Item::Child(child) = &mut entry.item else {
                unreachable!("only leaves hold segments");
            };
            if !child.remove(bounds, segment, orphans) {
                continue;
            }
            if child.entries.len() < MIN_ENTRIES {
                if let Item::Child(child) = self.entries.remove(i).item {
                    child.dissolve(orphans);
                }
            } else {
                entry.bounds = child.bounds();
            }
            return true;
        }
        false
    }

    fn dissolve(self, orphans: &mut Vec<Entry>) {
        for entry in self.entries {
            match entry.item {
                Item::Segment(_) => orphans.push(entry),
                Item::Child(child) => child.dissolve(orphans),
            }
        }
    }
}

impl Entry {
    fn around(node: Node) -> Entry {
        Entry {
            bounds: node.bounds(),
            item: Item::Child(node),
        }
    }
}

/// Finds the segments whose boxes overlap an area, touching edges included.
pub struct SpatialIndex {
    root: Node,
}

impl SpatialIndex {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        SpatialIndex {
            root: Node::empty_leaf(),
        }
    }

    pub fn insert(&mut self, bounds: Bounds, segment: u32) {
        self.insert_entry(Entry {
            bounds,
            item: Item::Segment(segment),
        });
    }

    fn insert_entry(&mut self, entry: Entry) {
        if let Some(sibling) = self.root.insert(entry) {
            let old = std::mem::replace(&mut self.root, Node::empty_leaf());
            self.root = Node {
                leaf: false,
                entries: vec![Entry::around(old), Entry::around(sibling)],
            };
        }
    }

    /// Removes the segment inserted with exactly these bounds.
    pub fn remove(&mut self, bounds: Bounds, segment: u32) -> bool {
        // Orphans go back only once the tree is whole again: reinserting on the
        // way down could walk into a node the removal is still working on.
        let mut orphans = Vec::new();
        if !self.root.remove(bounds, segment, &mut orphans) {
            return false;
        }

        while !self.root.leaf && self.root.entries.len() == 1 {
            if let Some(Entry {
                item: Item::Child(child),
                ..
            }) = self.root.entries.pop()
            {
                self.root = child;
            }
        }
        if !self.root.leaf && self.root.entries.is_empty() {
            self.root = Node::empty_leaf();
        }

        for orphan in orphans {
            self.insert_entry(orphan);
        }
        true
    }

    pub fn search(&self, bounds: Bounds) -> Vec<u32> {
        let mut found = Vec::new();
        self.root.search(bounds, &mut found);
        found
    }
}
