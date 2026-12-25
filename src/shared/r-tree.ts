// Basic Rectangle class to represent bounding boxes
class Rectangle {
    constructor(
        public minX: number,
        public minY: number,
        public maxX: number,
        public maxY: number
    ) {}

    // Calculate area of rectangle
    area(): number {
        return (this.maxX - this.minX) * (this.maxY - this.minY);
    }

    // Half the perimeter. Unlike the area it isn't 0 for a flat box.
    halfPerimeter(): number {
        return this.maxX - this.minX + (this.maxY - this.minY);
    }

    // Check if this rectangle intersects with another
    intersects(other: Rectangle): boolean {
        return !(
            this.maxX < other.minX ||
            this.minX > other.maxX ||
            this.maxY < other.minY ||
            this.minY > other.maxY
        );
    }

    // Check if this rectangle contains another
    contains(other: Rectangle): boolean {
        return (
            this.minX <= other.minX &&
            this.minY <= other.minY &&
            this.maxX >= other.maxX &&
            this.maxY >= other.maxY
        );
    }

    // Calculate the minimum bounding rectangle that contains both rectangles
    union(other: Rectangle): Rectangle {
        return new Rectangle(
            Math.min(this.minX, other.minX),
            Math.min(this.minY, other.minY),
            Math.max(this.maxX, other.maxX),
            Math.max(this.maxY, other.maxY)
        );
    }

    // Calculate area increase needed to contain another rectangle
    expansionArea(other: Rectangle): number {
        const unionRect = this.union(other);
        return unionRect.area() - this.area();
    }

    // Check if this rectangle equals another rectangle
    equals(other: Rectangle): boolean {
        return (
            this.minX === other.minX &&
            this.minY === other.minY &&
            this.maxX === other.maxX &&
            this.maxY === other.maxY
        );
    }
}

// How much two boxes differ in size. The box of straight track along an axis is
// flat, and so is the box of a whole line of it: every area is 0. Half the
// perimeter then still tells near from far.
type SizeDifference = { area: number; halfPerimeter: number };

// What `box` grows by to contain `added` as well
function growth(box: Rectangle, added: Rectangle): SizeDifference {
    const union = box.union(added);
    return {
        area: union.area() - box.area(),
        halfPerimeter: union.halfPerimeter() - box.halfPerimeter(),
    };
}

// Compares by area, then by half the perimeter: negative when `a` is smaller
function compareSizes(a: SizeDifference, b: SizeDifference): number {
    return a.area - b.area || a.halfPerimeter - b.halfPerimeter;
}

// Entry represents either a data object (leaf) or child node (internal)
class RTreeEntry<T> {
    constructor(
        public mbr: Rectangle, // Minimum Bounding Rectangle
        public child?: RTreeNode<T>, // Child node (for internal nodes)
        public data?: T // Data object (for leaf nodes)
    ) {}

    isLeaf(): boolean {
        return this.data !== undefined;
    }
}

// RTree Node - can be either leaf or internal node
class RTreeNode<T> {
    public entries: RTreeEntry<T>[] = [];
    public isLeaf: boolean;

    constructor(isLeaf: boolean = false) {
        this.isLeaf = isLeaf;
    }

    // Add an entry to this node
    addEntry(entry: RTreeEntry<T>): void {
        this.entries.push(entry);
    }

    // Calculate the MBR that encompasses all entries in this node
    calculateMBR(): Rectangle | null {
        if (this.entries.length === 0) return null;

        let mbr = new Rectangle(
            this.entries[0].mbr.minX,
            this.entries[0].mbr.minY,
            this.entries[0].mbr.maxX,
            this.entries[0].mbr.maxY
        );

        for (let i = 1; i < this.entries.length; i++) {
            mbr = mbr.union(this.entries[i].mbr);
        }

        return mbr;
    }
}

// Main R-tree class
class RTree<T> {
    private root: RTreeNode<T>;
    private maxEntries: number;
    private minEntries: number;

    constructor(maxEntries: number = 4) {
        this.maxEntries = maxEntries;
        this.minEntries = Math.ceil(maxEntries / 2);
        this.root = new RTreeNode<T>(true); // Start with leaf node
    }

    // Insert a data object with its bounding rectangle
    insert(rectangle: Rectangle, data: T): void {
        const entry = new RTreeEntry(rectangle, undefined, data);
        const insertResult = this.insertEntry(this.root, entry);

        // Handle root split
        if (insertResult.split) {
            const newRoot = new RTreeNode<T>(false);
            newRoot.addEntry(
                new RTreeEntry(
                    insertResult.node.calculateMBR()!,
                    insertResult.node
                )
            );
            newRoot.addEntry(
                new RTreeEntry(
                    insertResult.splitNode!.calculateMBR()!,
                    insertResult.splitNode
                )
            );
            this.root = newRoot;
        }
    }

    // Internal method to insert an entry
    private insertEntry(
        node: RTreeNode<T>,
        entry: RTreeEntry<T>
    ): InsertResult<T> {
        if (node.isLeaf) {
            // Insert directly into leaf node
            node.addEntry(entry);

            if (node.entries.length > this.maxEntries) {
                // Split the node
                const splitNode = this.splitNode(node);
                return { node, split: true, splitNode };
            }

            return { node, split: false };
        } else {
            // Find the best child node to insert into
            const bestChild = this.chooseSubtree(node, entry.mbr);
            const insertResult = this.insertEntry(bestChild.child!, entry);

            // Update the MBR of the child entry
            bestChild.mbr = bestChild.child!.calculateMBR()!;

            // Handle child split
            if (insertResult.split) {
                const newEntry = new RTreeEntry(
                    insertResult.splitNode!.calculateMBR()!,
                    insertResult.splitNode
                );
                node.addEntry(newEntry);

                if (node.entries.length > this.maxEntries) {
                    const splitNode = this.splitNode(node);
                    return { node, split: true, splitNode };
                }
            }

            return { node, split: false };
        }
    }

    // Choose the best child node for insertion (minimize enlargement)
    private chooseSubtree(
        node: RTreeNode<T>,
        rectangle: Rectangle
    ): RTreeEntry<T> {
        let bestEntry = node.entries[0];
        let minGrowth = growth(bestEntry.mbr, rectangle);
        let minArea = bestEntry.mbr.area();

        for (let i = 1; i < node.entries.length; i++) {
            const entry = node.entries[i];
            const entryGrowth = growth(entry.mbr, rectangle);
            const area = entry.mbr.area();

            // Choose entry with least growth, tie-break by smallest area
            const order = compareSizes(entryGrowth, minGrowth);
            if (order < 0 || (order === 0 && area < minArea)) {
                bestEntry = entry;
                minGrowth = entryGrowth;
                minArea = area;
            }
        }

        return bestEntry;
    }

    // Simple linear split algorithm
    private splitNode(node: RTreeNode<T>): RTreeNode<T> {
        const newNode = new RTreeNode<T>(node.isLeaf);
        const entries = node.entries;

        // Find the pair of entries with maximum separation
        let maxWaste: SizeDifference = { area: -1, halfPerimeter: -Infinity };
        let seed1 = 0,
            seed2 = 1;

        for (let i = 0; i < entries.length; i++) {
            for (let j = i + 1; j < entries.length; j++) {
                const rect1 = entries[i].mbr;
                const rect2 = entries[j].mbr;
                const union = rect1.union(rect2);
                const waste = {
                    area: union.area() - rect1.area() - rect2.area(),
                    halfPerimeter:
                        union.halfPerimeter() -
                        rect1.halfPerimeter() -
                        rect2.halfPerimeter(),
                };

                if (compareSizes(waste, maxWaste) > 0) {
                    maxWaste = waste;
                    seed1 = i;
                    seed2 = j;
                }
            }
        }

        // Clear original node and add seed entries
        node.entries = [];
        node.addEntry(entries[seed1]);
        newNode.addEntry(entries[seed2]);

        // Distribute remaining entries
        for (let i = 0; i < entries.length; i++) {
            if (i === seed1 || i === seed2) continue;

            const entry = entries[i];
            const group1MBR = node.calculateMBR()!;
            const group2MBR = newNode.calculateMBR()!;

            const order = compareSizes(
                growth(group1MBR, entry.mbr),
                growth(group2MBR, entry.mbr)
            );

            // Add to group with less growth needed
            if (order < 0) {
                node.addEntry(entry);
            } else if (order > 0) {
                newNode.addEntry(entry);
            } else {
                // Tie-break by smaller area
                if (group1MBR.area() <= group2MBR.area()) {
                    node.addEntry(entry);
                } else {
                    newNode.addEntry(entry);
                }
            }
        }

        this.fillUp(node, newNode);
        this.fillUp(newNode, node);
        return newNode;
    }

    // Move entries from `source` to `node` until it has the minimum fill, each
    // time the one `node` grows least by. Without it, nested or equal boxes all
    // stay in one group, and every split adds a level with a single child.
    private fillUp(node: RTreeNode<T>, source: RTreeNode<T>): void {
        while (node.entries.length < this.minEntries) {
            const mbr = node.calculateMBR()!;
            let best = 0;
            let minGrowth = growth(mbr, source.entries[0].mbr);
            for (let i = 1; i < source.entries.length; i++) {
                const entryGrowth = growth(mbr, source.entries[i].mbr);
                if (compareSizes(entryGrowth, minGrowth) < 0) {
                    best = i;
                    minGrowth = entryGrowth;
                }
            }
            node.addEntry(source.entries.splice(best, 1)[0]);
        }
    }

    // Search for all objects that intersect with the query rectangle
    search(queryRect: Rectangle): T[] {
        const results: T[] = [];
        this.searchNode(this.root, queryRect, results);
        return results;
    }

    private searchNode(
        node: RTreeNode<T>,
        queryRect: Rectangle,
        results: T[]
    ): void {
        for (const entry of node.entries) {
            if (entry.mbr.intersects(queryRect)) {
                if (node.isLeaf) {
                    // Leaf node - add data to results
                    results.push(entry.data!);
                } else {
                    // Internal node - recursively search child
                    this.searchNode(entry.child!, queryRect, results);
                }
            }
        }
    }

    // Get all objects in the tree (for debugging/testing)
    getAllObjects(): T[] {
        const results: T[] = [];
        this.getAllFromNode(this.root, results);
        return results;
    }

    private getAllFromNode(node: RTreeNode<T>, results: T[]): void {
        for (const entry of node.entries) {
            if (node.isLeaf) {
                results.push(entry.data!);
            } else {
                this.getAllFromNode(entry.child!, results);
            }
        }
    }

    // Remove an entry from the tree by rectangle and data
    remove(rectangle: Rectangle, data: T): boolean {
        // Items of the nodes dissolved on the way back up. They go back in
        // only once the tree is whole again: reinserting mid-descent can walk
        // into a node emptied by the dissolve, or split a node the descent is
        // still working on.
        const orphans: RTreeEntry<T>[] = [];
        if (!this.deleteEntry(this.root, rectangle, data, orphans)) {
            return false;
        }

        // Shrink the root: one with a single child hands over to that child,
        // and one left with no children becomes an empty leaf
        while (!this.root.isLeaf && this.root.entries.length === 1) {
            this.root = this.root.entries[0].child!;
        }
        if (!this.root.isLeaf && this.root.entries.length === 0) {
            this.root = new RTreeNode<T>(true);
        }

        for (const orphan of orphans) {
            this.insert(orphan.mbr, orphan.data!);
        }
        return true;
    }

    // Remove an entry from the tree by data only (searches for the data)
    removeByData(data: T): boolean {
        const entry = this.findEntryByData(this.root, data);
        if (entry) {
            return this.remove(entry.mbr, data);
        }
        return false;
    }

    // Find an entry by its data object
    private findEntryByData(node: RTreeNode<T>, data: T): RTreeEntry<T> | null {
        if (node.isLeaf) {
            return node.entries.find(entry => entry.data === data) || null;
        } else {
            for (const entry of node.entries) {
                const found = this.findEntryByData(entry.child!, data);
                if (found) return found;
            }
        }
        return null;
    }

    // Internal method to delete an entry. A child left under the minimum
    // fill is dissolved: it leaves `node` and its items go to `orphans`.
    private deleteEntry(
        node: RTreeNode<T>,
        rectangle: Rectangle,
        data: T,
        orphans: RTreeEntry<T>[]
    ): boolean {
        if (node.isLeaf) {
            // Find and remove the entry from leaf node
            const entryIndex = node.entries.findIndex(
                entry => entry.data === data && entry.mbr.equals(rectangle)
            );

            if (entryIndex === -1) {
                return false; // Entry not found
            }

            // Remove the entry
            node.entries.splice(entryIndex, 1);
            return true;
        }

        // Find the child node that contains the entry
        for (let i = 0; i < node.entries.length; i++) {
            const entry = node.entries[i];
            if (
                !entry.mbr.contains(rectangle) ||
                !this.deleteEntry(entry.child!, rectangle, data, orphans)
            ) {
                continue;
            }

            if (entry.child!.entries.length < this.minEntries) {
                this.collectAllEntries(entry.child!, orphans);
                node.entries.splice(i, 1);
            } else {
                entry.mbr = entry.child!.calculateMBR()!;
            }
            return true;
        }
        return false; // Entry not found
    }

    // Collect the item entries under a node (including nested entries)
    private collectAllEntries(
        node: RTreeNode<T>,
        entries: RTreeEntry<T>[]
    ): void {
        if (node.isLeaf) {
            // For leaf nodes, add all entries
            entries.push(...node.entries);
        } else {
            // For internal nodes, recursively collect from children
            for (const entry of node.entries) {
                this.collectAllEntries(entry.child!, entries);
            }
        }
    }
}

// Helper interface for insert operations
interface InsertResult<T> {
    node: RTreeNode<T>;
    split: boolean;
    splitNode?: RTreeNode<T>;
}

export { RTree, Rectangle };
