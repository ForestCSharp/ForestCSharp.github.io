const k_demo_loaders = new Map([
	["camera-projection", () => import("./demos/camera-projection.js?v=20261230a")],
	["vector-from-basis", () => import("./demos/vector-foundations.js?v=20261230a")],
	["vector-addition", () => import("./demos/vector-foundations.js?v=20261230a")],
	["vector-dot-product", () => import("./demos/vector-foundations.js?v=20261230a")]
]);

export async function load_demo(name)
{
	const load = k_demo_loaders.get(name);

	if (!load)
	{
		throw new Error(`Unknown interactive demo: ${name}`);
	}

	return load();
}
