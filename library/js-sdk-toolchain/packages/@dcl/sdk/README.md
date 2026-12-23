# @dcl/sdk

Main SDK package for building Decentraland scenes.

## Overview

The Decentraland SDK provides a complete framework for creating interactive 3D scenes in the Decentraland metaverse. It includes:

- Entity Component System (ECS) for scene development
- UI components and layout tools
- Asset management utilities
- Scene networking capabilities
- Input handling and interactions

## Installation

```bash
npm install @dcl/sdk
```

## Quick Start

1. Create a new scene:

```bash
npx @dcl/sdk-commands init
```

2. Start the development server:

```bash
npm start
```

## Usage

```typescript
import { engine, Entity, Transform, GltfContainer } from '@dcl/sdk/ecs'

// Create an entity
const entity = engine.addEntity()

// Add components
Transform.create(entity, {
  position: { x: 8, y: 0, z: 8 },
  scale: { x: 1, y: 1, z: 1 }
})

GltfContainer.create(entity, {
  src: 'models/myModel.glb'
})
```

## Features

### Removing synchronized entities

On a client in sync with the scene's server, `engine.removeEntity(entity)` asks the server
to remove a synchronized entity, and returns `false`. The entity, its components and the
references to it stay as they are until the server accepts. If the server refuses, nothing
changes. (`false` is also the answer for a reserved entity, which is never released.)

The entity is still there on the next frames, so a system that finds it runs again on it.
Do what goes with the removal once per entity:

```ts
const taken = new Set<Entity>()

engine.addSystem(() => {
  for (const [entity] of engine.getEntitiesWith(Coin)) {
    if (taken.has(entity) || !isTouched(entity)) continue
    taken.add(entity)
    score++
    engine.removeEntity(entity)
  }
})
```

Calling `removeEntity` again asks again, at most once per second for each entity.
Until the client has synced with the server, a removal is immediate on that client. The server
still decides whether it applies to the others, and the entity comes back with the server's
state if it was refused.

The server runs the `validateBeforeChange` check of every component on the entity, with
`newValue` set to `undefined`. One refusal keeps the entity. A check that throws refuses too,
and the error is logged.

`removeEntityWithChildren` asks for each synchronized entity in the tree; the checks can
accept or refuse them independently. Unsynchronized entities and entities removed by the
server are removed immediately. For five seconds after a removal, the server drops the updates
of that entity that were still on their way. A new entity may use the same network id at any time.

The SDK registers its approval callback with `engine.addEntityRemovalHandler()`. Handlers
run synchronously before local state is cleared and must be fast and non-throwing.
A slow or throwing handler can disrupt the engine tick; one that always defers can
prevent local cleanup, including on the server. Use the returned unregister function
when a handler is no longer needed.

The hook coordinates local removal and is not an authorization boundary. The server
still validates peer deletion requests, and the synchronization transport only accepts
network deletions from the authoritative server. Incoming CRDT deletions bypass these
handlers, so a local handler cannot veto an authoritative deletion.

### Components

- Transform
- GltfContainer
- Material
- UiTransform
- AudioSource
- And many more...

### Systems

- Input handling
- Physics
- Animation
- Networking

### UI Framework

- Flexbox layout
- React-like components
- Event handling

## Development

### Building the Package

```bash
make build
```

### Testing

```bash
# Run all tests
make test
```

### Development Commands

For local development, you can also use:

```bash
# Clean all build artifacts and reinstall dependencies
make clean && make install

# Format and fix linting issues
make lint-fix

# Update dependencies across packages
make sync-deps
```

## Documentation

- [SDK Documentation](https://docs.decentraland.org/creator/development-guide/sdk7/sdk-101/)
- [Scene Examples](https://github.com/decentraland/sdk7-goerli-plaza)
- [ECS](https://docs.decentraland.org/creator/development-guide/sdk7/entities-components/)

## Architecture Decisions

For a deeper understanding of the SDK architecture:

- [ADR-117: CRDT Protocol for Scenes](https://adr.decentraland.org/adr/ADR-117)
- [ADR-123: Schema and Serialization](https://adr.decentraland.org/adr/ADR-123)
- [ADR-165: Component Declaration](https://adr.decentraland.org/adr/ADR-165)
