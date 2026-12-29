import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { create_button, create_range_control } from "../controls.js?v=20261229a";
import {
	add_help,
	dispose_scene,
	k_background_color,
	k_blue_color,
	k_default_aspect_ratio,
	k_green_color,
	k_grid_line_color,
	k_orange_color,
	k_viewer_far_plane,
	k_viewer_fov_degrees,
	k_viewer_near_plane,
	k_yellow_color,
	orbit_from_keyboard
} from "../scene-tools.js?v=20261229a";

const k_defaults = {
	fov: 55,
	near: 1,
	far: 14,
	object_depth: 8
};

const k_min_plane_gap = 0.5;
const k_default_observer_offset = new THREE.Vector3(18, 13, 22);
const k_observer_layer = 1;
const k_observer_min_distance = 7;
const k_observer_max_distance = 50;
const k_projection_camera_position = new THREE.Vector3(0, 1.7, 8);
const k_projection_target = new THREE.Vector3(0, 0.8, 0);
const k_inset_background_color = 0x151d20;
const k_fog_start = 20;
const k_fog_end = 42;
const k_grid_size = 30;
const k_grid_height = -0.02;
const k_sky_light = { sky_color: 0xbfd8ff, ground_color: 0x16231e, intensity: 2.1 };
const k_key_light = { color: 0xffffff, intensity: 3.2, position: [7, 11, 6] };
const k_cube = { size: 1.7, position: [-2.5, 0.85, -1.8], rotation: [0.18, 0.52, 0.08] };
const k_torus = { radius: 0.9, tube_radius: 0.28, tube_segments: 96, radial_segments: 12, position: [2.25, 1.2, -4.3], rotation: [0.35, -0.25, 0.18] };
const k_column = { top_radius: 0.65, bottom_radius: 0.95, height: 2.7, radial_segments: 24, position: [0.25, 1.35, -7.6] };
const k_sphere = { radius: 0.72, width_segments: 32, height_segments: 20 };
const k_blue_finish = { color: k_blue_color, roughness: 0.48, metalness: 0.08 };
const k_orange_finish = { color: k_orange_color, roughness: 0.42, metalness: 0.06 };
const k_green_finish = { color: k_green_color, roughness: 0.38, metalness: 0.08 };
const k_yellow_finish = { color: k_yellow_color, roughness: 0.32, metalness: 0.16 };
const k_fov_range = { min: 20, max: 100, step: 1, digits: 0, unit: "°" };
const k_near_range = { min: 0.25, max: 8, step: 0.25, digits: 2 };
const k_far_range = { min: 2, max: 25, step: 0.5, digits: 1 };
const k_object_depth_range = { min: 0.25, max: 30, step: 0.25, digits: 2 };
const k_near_plane_opacity = 0.13;
const k_far_plane_opacity = 0.08;
const k_inset_width_fraction = 0.38;
const k_inset_right_fraction = 0.03;
const k_inset_top_fraction = 0.04;

function set_layer(object, layer)
{
	object.traverse((child) => child.layers.set(layer));
}

export function create_demo(context)
{
	const scene = new THREE.Scene();
	const world_background = new THREE.Color(k_background_color);
	const inset_background = new THREE.Color(k_inset_background_color);
	const frustum_center = new THREE.Vector3();
	const forward = new THREE.Vector3();
	const plane_position = new THREE.Vector3();
	const observer_offset = new THREE.Vector3();

	scene.background = world_background;
	scene.fog = new THREE.Fog(k_background_color, k_fog_start, k_fog_end);

	const projection_camera = new THREE.PerspectiveCamera(
		k_defaults.fov,
		k_default_aspect_ratio,
		k_defaults.near,
		k_defaults.far
	);
	projection_camera.position.copy(k_projection_camera_position);
	projection_camera.lookAt(k_projection_target);
	projection_camera.updateMatrixWorld(true);
	projection_camera.getWorldDirection(forward);
	frustum_center.copy(projection_camera.position)
		.addScaledVector(forward, (k_defaults.near + k_defaults.far) * 0.5);
	projection_camera.layers.set(0);

	const observer_camera = new THREE.PerspectiveCamera(k_viewer_fov_degrees, k_default_aspect_ratio, k_viewer_near_plane, k_viewer_far_plane);
	observer_camera.position.copy(frustum_center).add(k_default_observer_offset);
	observer_camera.lookAt(frustum_center);
	observer_camera.layers.enable(k_observer_layer);

	const orbit_controls = new OrbitControls(observer_camera, context.canvas);
	orbit_controls.target.copy(frustum_center);
	orbit_controls.enableDamping = false;
	orbit_controls.enablePan = false;
	orbit_controls.minDistance = k_observer_min_distance;
	orbit_controls.maxDistance = k_observer_max_distance;
	orbit_controls.addEventListener("change", context.invalidate);

	const ambient = new THREE.HemisphereLight(k_sky_light.sky_color, k_sky_light.ground_color, k_sky_light.intensity);
	scene.add(ambient);

	const key_light = new THREE.DirectionalLight(k_key_light.color, k_key_light.intensity);
	key_light.position.set(...k_key_light.position);
	scene.add(key_light);

	const grid = new THREE.GridHelper(k_grid_size, k_grid_size, k_green_color, k_grid_line_color);
	grid.position.y = k_grid_height;
	scene.add(grid);

	const stage_material = new THREE.MeshStandardMaterial(k_blue_finish);
	const warm_material = new THREE.MeshStandardMaterial(k_orange_finish);
	const green_material = new THREE.MeshStandardMaterial(k_green_finish);

	const cube = new THREE.Mesh(new THREE.BoxGeometry(k_cube.size, k_cube.size, k_cube.size), stage_material);
	cube.position.set(...k_cube.position);
	cube.rotation.set(...k_cube.rotation);
	scene.add(cube);

	const torus = new THREE.Mesh(new THREE.TorusKnotGeometry(k_torus.radius, k_torus.tube_radius, k_torus.tube_segments, k_torus.radial_segments), warm_material);
	torus.position.set(...k_torus.position);
	torus.rotation.set(...k_torus.rotation);
	scene.add(torus);

	const column = new THREE.Mesh(new THREE.CylinderGeometry(k_column.top_radius, k_column.bottom_radius, k_column.height, k_column.radial_segments), green_material);
	column.position.set(...k_column.position);
	scene.add(column);

	const moving_object = new THREE.Mesh(
		new THREE.SphereGeometry(k_sphere.radius, k_sphere.width_segments, k_sphere.height_segments),
		new THREE.MeshStandardMaterial(k_yellow_finish)
	);
	scene.add(moving_object);

	const camera_helper = new THREE.CameraHelper(projection_camera);
	set_layer(camera_helper, k_observer_layer);
	scene.add(camera_helper);

	const near_plane = new THREE.Mesh(
		new THREE.PlaneGeometry(1, 1),
		new THREE.MeshBasicMaterial({
			color: k_green_color,
			transparent: true,
			opacity: k_near_plane_opacity,
			depthWrite: false,
			side: THREE.DoubleSide
		})
	);
	const far_plane = new THREE.Mesh(
		new THREE.PlaneGeometry(1, 1),
		new THREE.MeshBasicMaterial({
			color: k_orange_color,
			transparent: true,
			opacity: k_far_plane_opacity,
			depthWrite: false,
			side: THREE.DoubleSide
		})
	);
	set_layer(near_plane, k_observer_layer);
	set_layer(far_plane, k_observer_layer);
	near_plane.renderOrder = 2;
	far_plane.renderOrder = 1;
	scene.add(near_plane, far_plane);

	const world_label = document.createElement("span");
	world_label.className = "cg-demo__view-label";
	world_label.textContent = "World view";

	const inset_frame = document.createElement("div");
	inset_frame.className = "cg-demo__inset-frame";
	const inset_label = document.createElement("span");
	inset_label.className = "cg-demo__view-label cg-demo__view-label--inset";
	inset_label.textContent = "Camera output";
	inset_frame.append(inset_label);
	context.overlay.append(world_label, inset_frame);

	const state = { ...k_defaults };

	function update_plane(mesh, distance)
	{
		const height = 2 * Math.tan(THREE.MathUtils.degToRad(state.fov) * 0.5) * distance;
		const width = height * k_default_aspect_ratio;
		plane_position.copy(projection_camera.position).addScaledVector(forward, distance);
		mesh.position.copy(plane_position);
		mesh.quaternion.copy(projection_camera.quaternion);
		mesh.scale.set(width, height, 1);
	}

	function update_projection()
	{
		observer_offset.subVectors(observer_camera.position, orbit_controls.target);
		projection_camera.fov = state.fov;
		projection_camera.near = state.near;
		projection_camera.far = state.far;
		projection_camera.aspect = k_default_aspect_ratio;
		projection_camera.updateProjectionMatrix();
		projection_camera.updateMatrixWorld(true);

		projection_camera.getWorldDirection(forward);
		frustum_center.copy(projection_camera.position)
			.addScaledVector(forward, (state.near + state.far) * 0.5);
		orbit_controls.target.copy(frustum_center);
		observer_camera.position.copy(frustum_center).add(observer_offset);
		observer_camera.lookAt(frustum_center);
		orbit_controls.update();
		moving_object.position.copy(projection_camera.position).addScaledVector(forward, state.object_depth);
		update_plane(near_plane, state.near);
		update_plane(far_plane, state.far);
		camera_helper.update();
		context.invalidate();
	}

	const fov_control = create_range_control(context.controls, {
		label: "Vertical FOV",
		...k_fov_range,
		value: state.fov,
		on_input(value)
		{
			state.fov = value;
			update_projection();
		}
	});

	const near_control = create_range_control(context.controls, {
		label: "Near plane",
		...k_near_range,
		value: state.near,
		on_input(value)
		{
			state.near = value;
			if (state.near > state.far - k_min_plane_gap)
			{
				state.far = state.near + k_min_plane_gap;
				far_control.set_value(state.far);
			}
			update_projection();
		}
	});

	const far_control = create_range_control(context.controls, {
		label: "Far plane",
		...k_far_range,
		value: state.far,
		on_input(value)
		{
			state.far = value;
			if (state.far < state.near + k_min_plane_gap)
			{
				state.near = state.far - k_min_plane_gap;
				near_control.set_value(state.near);
			}
			update_projection();
		}
	});

	const depth_control = create_range_control(context.controls, {
		label: "Object depth",
		...k_object_depth_range,
		value: state.object_depth,
		on_input(value)
		{
			state.object_depth = value;
			update_projection();
		}
	});

	function reset()
	{
		Object.assign(state, k_defaults);
		fov_control.set_value(state.fov);
		near_control.set_value(state.near);
		far_control.set_value(state.far);
		depth_control.set_value(state.object_depth);
		update_projection();
		observer_camera.position.copy(frustum_center).add(k_default_observer_offset);
		orbit_controls.target.copy(frustum_center);
		observer_camera.lookAt(frustum_center);
		orbit_controls.update();
	}

	create_button(context.controls, "Reset", reset);

	add_help(context, "Drag to orbit · Scroll or pinch to zoom · Arrow keys orbit when the canvas is focused");

	function handle_keyboard(event)
	{
		orbit_from_keyboard(event, observer_camera, orbit_controls);
	}

	context.canvas.addEventListener("keydown", handle_keyboard);
	update_projection();

	return {
		resize(size)
		{
			if (size.width > 0 && size.height > 0)
			{
				observer_camera.aspect = size.width / size.height;
				observer_camera.updateProjectionMatrix();
				context.invalidate();
			}
		},

		render(frame)
		{
			const { renderer, buffer_width, buffer_height } = frame;
			const inset_width = Math.round(buffer_width * k_inset_width_fraction);
			const inset_height = Math.round(inset_width / k_default_aspect_ratio);
			const inset_right = Math.round(buffer_width * k_inset_right_fraction);
			const inset_top = Math.round(buffer_height * k_inset_top_fraction);
			const inset_x = buffer_width - inset_right - inset_width;
			const inset_y = buffer_height - inset_top - inset_height;

			scene.background = world_background;
			renderer.setScissorTest(false);
			renderer.setViewport(0, 0, buffer_width, buffer_height);
			renderer.clear(true, true, true);
			renderer.render(scene, observer_camera);

			scene.background = inset_background;
			renderer.setScissorTest(true);
			renderer.setScissor(inset_x, inset_y, inset_width, inset_height);
			renderer.setViewport(inset_x, inset_y, inset_width, inset_height);
			renderer.clear(true, true, true);
			renderer.render(scene, projection_camera);
			renderer.setScissorTest(false);
			scene.background = world_background;
		},

		dispose()
		{
			context.canvas.removeEventListener("keydown", handle_keyboard);
			orbit_controls.removeEventListener("change", context.invalidate);
			orbit_controls.dispose();
			dispose_scene(scene);
		}
	};
}
