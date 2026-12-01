"""Export an inspection-only snapshot of the installed GASP biped Control Rig."""

import json
import os
from pathlib import Path

import unreal


def pin_data(pin):
    return {
        'name': pin.get_name(),
        'path': pin.get_pin_path(),
        'direction': str(pin.get_direction()),
        'type': pin.get_cpp_type(),
        'default': pin.get_default_value(),
        'from': [source.get_pin_path() for source in pin.get_linked_source_pins()],
        'to': [target.get_pin_path() for target in pin.get_linked_target_pins()],
        'pins': [pin_data(child) for child in pin.get_sub_pins()],
    }


def main():
    asset = unreal.load_asset('/Game/Blueprints/ControlRigs/CR_Biped_FootPlacement.CR_Biped_FootPlacement')
    if not asset:
        raise RuntimeError('Missing stock GASP foot placement Control Rig')
    graphs = {}
    for model in asset.get_all_models():
        nodes = []
        for node in model.get_nodes():
            nodes.append({'name': node.get_node_path(), 'title': node.get_node_title(),
                          'kind': node.get_class().get_name(), 'pins': [pin_data(pin) for pin in node.get_pins()]})
        graphs[model.get_node_path()] = nodes
    if not any(graphs.values()):
        raise RuntimeError('No GASP Control Rig graph nodes')
    out = Path(os.environ['GASP_FOOT_RIG_OUT'])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(graphs, separators=(',', ':')) + '\n', encoding='utf-8')
    unreal.log(f'GASP foot rig inventory: {len(graphs)} graphs and {sum(map(len, graphs.values()))} nodes')


if __name__ == '__main__':
    main()
