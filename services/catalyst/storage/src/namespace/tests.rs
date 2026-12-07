use super::*;

#[test]
fn every_namespace_sits_under_its_class_directory() {
    for namespace in NAMESPACES {
        let (top, name) = namespace.path.split_once('/').expect("a class and a name");
        assert_eq!(top, namespace.class.dir(), "{namespace:?}");
        assert!(!name.is_empty() && !name.contains('/'), "{namespace:?}");
    }
}
