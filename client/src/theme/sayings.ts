// Original footer sayings for the Hogwarts look, one set per house, written for MailSocket in the spirit of each house's
// values. (Not quotes from the books: the owner can add their own favourite lines in quotes.txt on their own computer,
// which the footer then uses instead; see GET /api/theme/quotes.)
import type { HouseId } from '../types';

export const HOUSE_SAYINGS: Record<HouseId, string[]> = {
  gryffindor: [
    'Brave is finishing the card you were afraid to start.',
    'Courage in code: ship it, then make it better.',
    'A bold owl still waits for the right moment to fly.',
    'Stand by your team, even when the build is red.',
    'Daring gets you into the adventure; patience gets you out.',
    'Every hero once pressed Send with shaking hands.',
    'Step forward first, and hold the door for the next one.',
    'Fear is a good teacher and a poor manager.'
  ],
  slytherin: [
    'Ambition plans three moves ahead and tests all three.',
    'Cunning is reading the whole board before moving a card.',
    'Great things are built quietly, one careful step at a time.',
    'Resourceful minds turn every blocker into a shortcut.',
    'Aim high, keep notes, and never waste a good idea.',
    'The clever serpent waits, watches, then strikes at the bug.',
    'Leadership is making the plan so clear others can follow it.',
    'Win with style, review with honesty.'
  ],
  ravenclaw: [
    'Wit sharpens with every question you dare to ask.',
    'Read the log twice; wisdom hides in the second line.',
    'A curious mind is the fastest debugger.',
    'Learning never ends, it only changes subjects.',
    'Good notes today are good answers tomorrow.',
    'The eagle sees the whole valley before it lands.',
    'An open mind has room for the better solution.',
    'Clarity is kindness to whoever reads your work next.'
  ],
  hufflepuff: [
    'Loyal teams finish what they start, together.',
    'Patience turns a long list into a done list.',
    'Hard work is quiet, and it shows up in every detail.',
    'Fair play: share the credit, share the load.',
    'Kindness in review makes the next review easier.',
    'Steady hands build things that last.',
    'Show up, help out, and the board moves on its own.',
    'A good friend reads your pull request carefully.'
  ]
};
