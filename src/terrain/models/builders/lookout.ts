import type * as THREE from 'three';
import { lookoutGeometry } from '../lookoutGeo';
import { defineModelBuilder } from '../parts';

/** B03 · `builder: 'lookout'`: the whole fire lookout tower as one static model (geometry: ../lookoutGeo.ts). */
export default defineModelBuilder('lookout', (): THREE.BufferGeometry => lookoutGeometry('all'));
