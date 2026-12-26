// How Rust's function names are shortened.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { crateOf, nameWithTypes, plainName, shortName } from '../../profile/function-name.ts'

describe('when a function name is made plain', () => {
  for (const [what, name, plain] of [
    ['its crate hashes', 'avatar[23338421e3640e62]::animate::play_slot', 'avatar::animate::play_slot'],
    ['its generic arguments', '<alloc[1ce00c7d3abf2763]::vec::Vec<(u8, a::B<C>)>>::push::<D>', 'alloc::vec::Vec::push'],
    ['the trait it is for', '<a::B<C> as d::E<F>>::run', 'a::B::run'],
    ['its closures', 'a::b::run::{closure#0}::{closure#1}', 'a::b::run'],
    ['the copy it is', 'wgpu::submit[4]', 'wgpu::submit'],
    ['a call through a function trait', '<&mut a::b::run as core::ops::function::FnMut<(&mut World,)>>::call_mut', 'a::b::run'],
    ["an arrow in a function's type", '<a::System<fn(B) -> C, d::e>>::run', 'a::System::run']
  ] as const) {
    it(`should leave out ${what}`, () => {
      assert.equal(plainName(name), plain)
    })
  }

  it('should keep the number of a function that has only that', () => {
    assert.equal(plainName('wasm-function[1925]'), 'wasm-function[1925]')
  })

  it("should keep the browser's own names", () => {
    assert.deepEqual(['(idle)', '(garbage collector)', 'setBindGroup'].map(plainName), ['(idle)', '(garbage collector)', 'setBindGroup'])
  })
})

describe('when the types of a generic function matter', () => {
  for (const [what, name, given] of [
    ['its last type', 'a[23338421e3640e62]::run::<b::c::D>', 'a::run<D>'],
    ['each of them', 'a::run<b::C, d::E<f::G, h::I>>', 'a::run<C, E>'],
    ['nothing more of one that is not generic', '<a::B<C> as d::E>::run', 'a::B::run'],
    ['the types of a method', '<a::B<C>>::push::<e::F>', 'a::B::push<F>']
  ] as const) {
    it(`should give ${what}`, () => {
      assert.equal(nameWithTypes(name), given)
    })
  }
})

describe('when a plain name is put in a line', () => {
  it('should keep its crate and the function, with the type it belongs to', () => {
    assert.deepEqual(['a::b::c::run', 'a::b::Type::run', 'run', "a scene's own code"].map(shortName), ['a: run', 'a: Type::run', 'run', "a scene's own code"])
  })

  it('should find no crate where there is none', () => {
    assert.deepEqual(['a::run', 'run', 'Queue::Submit'].map(crateOf), ['a', undefined, undefined])
  })
})
