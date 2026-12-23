//! Numbered storage, handing out and listing numbers as `GenericEntityManager`
//! in src/shared/entity-manager.ts does: saved files depend on both.
use crate::Result;
use std::collections::VecDeque;

/// The largest number a saved file may give a joint or segment.
pub const MAX_NUMBER: u32 = 1_000_000;

pub struct Store<T> {
    /// Unused numbers, the next one to hand out in front.
    free: VecDeque<u32>,
    /// For each number there is room for, its place in `living`.
    places: Vec<Option<usize>>,
    living: Vec<(u32, T)>,
}

impl<T> Store<T> {
    pub fn new(capacity: u32) -> Self {
        let mut store = Store {
            free: VecDeque::new(),
            places: Vec::new(),
            living: Vec::new(),
        };
        store.grow(capacity);
        store
    }

    fn grow(&mut self, by: u32) {
        let old = self.places.len() as u32;
        self.free.extend(old..old + by);
        self.places.resize((old + by) as usize, None);
    }

    fn double(&mut self) {
        self.grow((self.places.len() as u32).max(1));
    }

    fn place(&self, n: u32) -> Option<usize> {
        *self.places.get(n as usize)?
    }

    fn put(&mut self, n: u32, value: T) {
        self.places[n as usize] = Some(self.living.len());
        self.living.push((n, value));
    }

    pub fn insert(&mut self, value: T) -> u32 {
        if self.free.is_empty() {
            self.double();
        }
        let n = self.free.pop_front().expect("doubling frees a number");
        self.put(n, value);
        n
    }

    pub fn insert_with_number(&mut self, n: u32, value: T) -> Result<()> {
        self.insert_with_numbers([(n, value)])
    }

    /// Like `insert_with_number` for each in turn, stopping at the first that
    /// is refused, but in one pass over the free numbers however high they are.
    pub fn insert_with_numbers(
        &mut self,
        entries: impl IntoIterator<Item = (u32, T)>,
    ) -> Result<()> {
        let result = entries.into_iter().try_for_each(|(n, value)| {
            // Checked before growing, so a hostile file can't ask for gigabytes.
            if n > MAX_NUMBER {
                return Err("number is above 1000000");
            }
            while n as usize >= self.places.len() {
                self.double();
            }
            if self.places[n as usize].is_some() {
                return Err("number is already in use");
            }
            self.put(n, value);
            Ok(())
        });
        let places = &self.places;
        self.free.retain(|&n| places[n as usize].is_none());
        result
    }

    pub fn remove(&mut self, n: u32) -> Option<T> {
        let place = self.place(n)?;
        let (_, value) = self.living.swap_remove(place);
        if let Some(&(moved, _)) = self.living.get(place) {
            self.places[moved as usize] = Some(place);
        }
        self.places[n as usize] = None;
        self.free.push_back(n);
        Some(value)
    }

    pub fn get(&self, n: u32) -> Option<&T> {
        self.place(n).map(|place| &self.living[place].1)
    }

    pub fn get_mut(&mut self, n: u32) -> Option<&mut T> {
        let place = self.place(n)?;
        Some(&mut self.living[place].1)
    }

    /// The numbers in use, in the order TypeScript lists them.
    pub fn numbers(&self) -> Vec<u32> {
        self.living.iter().map(|&(n, _)| n).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filled(count: u32) -> Store<u32> {
        let mut store = Store::new(10);
        for i in 0..count {
            assert_eq!(store.insert(i), i);
        }
        store
    }

    #[test]
    fn reuses_numbers_oldest_first() {
        let mut store = filled(10);
        assert_eq!(store.remove(3), Some(3));
        assert_eq!(store.remove(1), Some(1));
        assert_eq!(store.insert(10), 3);
        assert_eq!(store.insert(11), 1);
        assert_eq!(store.insert(12), 10);
    }

    #[test]
    fn removal_moves_the_last_into_the_gap() {
        let mut store = filled(4);
        store.remove(1);
        assert_eq!(store.numbers(), [0, 3, 2]);
        assert_eq!(store.get(3), Some(&3));
        assert_eq!(store.get(1), None);
        assert_eq!(store.remove(1), None);
        *store.get_mut(2).unwrap() = 20;
        assert_eq!(store.get(2), Some(&20));
    }

    #[test]
    fn refuses_numbers_in_use_or_past_the_limit() {
        let mut store = filled(2);
        assert!(store.insert_with_number(1, 9).is_err());
        assert!(store.insert_with_number(MAX_NUMBER + 1, 9).is_err());
        assert!(store.insert_with_number(u32::MAX, 9).is_err());
        assert_eq!(store.numbers(), [0, 1]);
        assert_eq!(store.get(1), Some(&1));
        assert_eq!(store.get(u32::MAX), None);
        assert_eq!(store.remove(u32::MAX), None);
        assert!(store.insert_with_number(MAX_NUMBER, 9).is_ok());
        assert_eq!(store.get(MAX_NUMBER), Some(&9));
        // The refusals left the free numbers as they were.
        assert_eq!(store.insert(2), 2);
    }
}
