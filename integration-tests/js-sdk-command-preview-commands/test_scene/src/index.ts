import { engine, Material, MeshCollider, MeshRenderer, Transform } from '@dcl/sdk/ecs';
import { Color4, Vector3 } from '@dcl/sdk/math';

export function main() {
    const box = engine.addEntity();
    Transform.create(box, { position: Vector3.create(8., 2., 8.) });
    MeshRenderer.setBox(box);
    MeshCollider.setBox(box);
    Material.setPbrMaterial(box, { albedoColor: Color4.create(0., 0., 1., 1.) });
}