import * as THREE from "three";

export const k_background_color = 0x0a0f10;
export const k_background_css_color = `#${k_background_color.toString(16).padStart(6, "0")}`;
export const k_green_color = 0x6ee7a8;
export const k_orange_color = 0xff9d69;
export const k_blue_color = 0x8eb7ff;
export const k_yellow_color = 0xf6d365;
export const k_grid_line_color = 0x263b35;
export const k_viewer_fov_degrees = 42;
export const k_viewer_near_plane = 0.1;
export const k_viewer_far_plane = 100;
export const k_default_aspect_ratio = 16 / 10;

const k_orbit_turn_step_radians = 0.12;
const k_orbit_tilt_step_radians = 0.10;
const k_orbit_zoom_step = 1;

export function dispose_scene(scene)
{
	const geometries = new Set();
	const materials = new Set();

	scene.traverse((object) =>
	{
		if (object.geometry)
		{
			geometries.add(object.geometry);
		}

		const object_materials = Array.isArray(object.material) ? object.material : [object.material];
		object_materials.filter(Boolean).forEach((material) => materials.add(material));
	});

	geometries.forEach((geometry) => geometry.dispose());
	materials.forEach((material) => material.dispose());
}

function apply_orbit_key(key, orbit, orbit_controls)
{
	switch (key)
	{
		case "ArrowLeft":
			orbit.theta -= k_orbit_turn_step_radians;
			return true;
		case "ArrowRight":
			orbit.theta += k_orbit_turn_step_radians;
			return true;
		case "ArrowUp":
			orbit.phi -= k_orbit_tilt_step_radians;
			return true;
		case "ArrowDown":
			orbit.phi += k_orbit_tilt_step_radians;
			return true;
		case "+":
		case "=":
			orbit.radius = Math.max(orbit_controls.minDistance, orbit.radius - k_orbit_zoom_step);
			return true;
		case "-":
			orbit.radius = Math.min(orbit_controls.maxDistance, orbit.radius + k_orbit_zoom_step);
			return true;
		default:
			return false;
	}
}

export function orbit_from_keyboard(event, camera, orbit_controls)
{
	const orbit = new THREE.Spherical().setFromVector3(camera.position.clone().sub(orbit_controls.target));
	if (!apply_orbit_key(event.key, orbit, orbit_controls))
	{
		return;
	}

	event.preventDefault();
	orbit.makeSafe();
	camera.position.copy(orbit_controls.target).add(new THREE.Vector3().setFromSpherical(orbit));
	camera.lookAt(orbit_controls.target);
	orbit_controls.update();
}

export function add_help(context, text)
{
	const help = document.createElement("p");
	help.className = "cg-demo__help";
	help.id = `cg-demo-help-${crypto.randomUUID()}`;
	help.textContent = text;
	context.controls.append(help);
	context.canvas.setAttribute("aria-describedby", help.id);
}
