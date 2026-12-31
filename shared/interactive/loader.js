(function load_interactive_markdeep_support()
{
	"use strict";

	if (!document.querySelector("link[data-cg-demo-styles]"))
	{
		const stylesheet = document.createElement("link");
		stylesheet.rel = "stylesheet";
		stylesheet.href = "/shared/interactive/cg-demo.css?v=20261230a";
		stylesheet.dataset.cgDemoStyles = "";
		document.head.append(stylesheet);
	}

	const options = window.markdeepOptions || {};
	const previous_on_load = options.onLoad;

	options.onLoad = function initialize_interactive_demos()
	{
		if (typeof previous_on_load === "function")
		{
			previous_on_load();
		}

		if (document.querySelector("script[data-cg-demo-bootstrap]"))
		{
			return;
		}

		const import_map = document.createElement("script");
		import_map.type = "importmap";
		import_map.textContent = JSON.stringify({
			imports: {
				three: "/shared/interactive/vendor/three/build/three.module.min.js",
				"three/addons/": "/shared/interactive/vendor/three/addons/"
			}
		});
		document.head.append(import_map);

		const bootstrap = document.createElement("script");
		bootstrap.type = "module";
		bootstrap.src = "/shared/interactive/bootstrap.js?v=20261230a";
		bootstrap.dataset.cgDemoBootstrap = "";
		document.head.append(bootstrap);
	};

	window.markdeepOptions = options;
})();
