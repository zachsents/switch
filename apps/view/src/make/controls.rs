//! Keys, switches, sliders, choices, fields, meters and tabs.

use super::*;

impl Cx<'_> {
    pub fn button(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn toggle(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn toggles(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn check(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn slider(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn segmented(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn select(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn input(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn rating(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn meter(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }

    pub fn tabs(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        self.col(n, i, t)
    }
}
