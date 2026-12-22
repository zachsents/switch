//! A table: its columns, rows, sorting, selection and keys.

use super::*;

impl Cx<'_> {
    pub fn table(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }
}
