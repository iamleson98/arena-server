//! Pure chess-server logic. No I/O, no async, no clock reads.

pub mod clock;
pub mod codec;
pub mod game;
pub mod glicko2;
pub mod ids;
pub mod pairing;
pub mod season;
