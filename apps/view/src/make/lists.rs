//! Lists to pick from and orders to follow: comboboxes, list boxes, commands, trees, mentions, pages, steps, timelines and waterfalls.

use super::*;

impl Cx<'_> {
    pub fn combobox(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn listbox(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn command(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn tree(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn mention(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn pagination(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn stepper(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn waterfall(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn timeline(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn timeline_event(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }
}
