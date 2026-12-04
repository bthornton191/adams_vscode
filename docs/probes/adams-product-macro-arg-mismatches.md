# Adams product macros: classification of the new E002/E004 hits

Card t_d67c6cb6. Read-only probe, 2026-12-04. No code changes.

## Result

All **69** hits that appear only with the product layer (67 E002, 2 E004) are **real argument mismatches in the Adams source**. None is a linter or generator false positive.

| class | hits | meaning |
|---|---|---|
| 1 | 17 | Adams source bug on a live path |
| 1 + dead | 36 | Adams source bug, but the call site is unreachable or has no caller |
| 3 | 16 | dead code only (file never loaded) |
| 2 | 0 | linter/generator false positive |

12 distinct defects (B1-B12, section 3). Method: dumped every E002/E004 present with core+product schema and absent with core only (`.probe_scratch/dump_new.py`, over `C:/Users/thornton/code/Adams/source`, Adams checkout HEAD `c2c60dfb07`, commit date 2026-11-30, `release/next` at `a39088e`); for each, read the macro's `!$` header and the `macro read ... user_entered_command=` registration, then searched `source/` (`git grep`) for callers and for loaders.

## 1. Live Adams result: undeclared parameter

Adams View 2026.1.0-010629 (built Jul 27 2026), batch mode (`mdi.bat aview ru-standard b aview.cmd exit`) in my own scratch folder, `.probe_scratch/live*/` inside the worktree. No Adams session of anyone else was touched; my batch sessions exited on their own.

Standalone macros created with `macro read ... user_entered_command=...` (headers copied from the real macros' style):

| test | call | result |
|---|---|---|
| undeclared param | `probe test declared alpha=3.0 bogus_param=42` | `ERROR: 'bogus_param' is not a valid parameter. The command was not executed.` |
| exact bug B2/B3 | `probe hp modify hardpointeger=abc location=1,2,3` (macro declares `$hardpoint`) | `'hardpointeger' is not a valid parameter. The command was not executed.` |
| same, correct name | `probe hp modify hardpoint=abc` | runs |
| nested in another macro | outer macro: command 1, bad call, command 3 | `Error detected on line number 8 ... of the macro '.MDI.probe_outer'. 'bogus_param' is not a valid parameter. The command was not executed.` Command 3 **still ran** (`outer_after` created). |
| misspelled | `alphaa=5.0` | rejected, macro body did not run |
| enum outside list | `probe test enum active=no_opinion` (`$active:t=list(on,off)`) | `ERROR: 'no_opinion' is not a valid option. The command was not executed.` |
| ambiguous prefix | `youngs_modulus=5` vs `youngs_modulus_roll/_cone` | `'youngs_modulus' is not a valid parameter` |
| unique prefix | `unique_p=9` for `unique_param_name` | accepted |
| unique prefix of the command's last word | `probe abbr create f_name=...` for `probe abbr create_by_macro` | accepted (used for B12) |
| two values to a scalar `t=file` | `pf=a.txt, b.txt` | `Invalid input. Enter return or a parameter. The command was not executed.` |

**Consequence for every class-1 hit:** Adams does not ignore the bad argument and does not run the macro with defaults. The whole product-macro call is rejected with an error in the log. A calling macro keeps going with its next command, so the failure is silent to the user except for the log, and later commands run on state that the missing call should have produced.

## 2. Type-2 (linter/generator)

None found. Checked specifically:
- `_resolve_target`/wrong macro file: for every command the registered file (`macro read ... file_name=`, or the `!USER_ENTERED_COMMAND` header) is the one whose `!$` header the table cites. Where several loaders register the same command (`gear gear_at_element hgp write_v1` in `preprocess.cmd` and `update_udes.cmd`; `bearing_at ... bear_crb_geo` in `macros_view.cmd` and a commented DevTools copy) they point to the same file.
- Second definition under another product: `acar template_builder hardpoint modify` is defined once (`macros_tem.cmd:292`). `acar standard_interface airspring` is defined once, by Truck (`atruck/.../macros_sta.cmd:4`); the Car-only `air_spring` is a different command (`macros_sta.cmd:104`), so the generator's `Adams Car Truck` attribution is right.
- Parameter forms the macro parser could miss: all declared params in the cited macros are plain `! $name:t=...` lines; the E002 names are absent from them.
- Prefix resolution: B12 is the only hit that depends on it (`create` -> `create_by_macro`). The linter's behaviour matches Adams (live test above).

No generator or linter fix is needed, so no linter/generator follow-up card is requested. The 69 hits are true positives; do not suppress them.

## 3. Defects (paste-ready for an Adams PD Jira ticket)

All paths relative to `source/`. Impact line follows section 1: the call is rejected, the caller continues.

**B1. `acar/src/analysis/macros/mac_ana_ful_svs_rht.cmd:576-584`: wrong argument set for `acar standard_interface airspring`.**
Branch `db_type == "ac_truck_airspring"` passes `spring, property_file_index, install_value, install_method, clean_prop_file_list, ...` (5 rejected args). That is the argument set of `acar standard_interface air_spring` (`acar/.../mac_sta_asp.cmd`), copied from the `ac_airspring` branch at line 562. The Truck macro (`atruck/src/standard_interface/macros/mac_sta_air.cmd`) declares only `airspring, property_file, adjustable_preload_var, preload_type, symmetric, error_variable`. The call at line 283 of the same file is correct. Fix: build the call like line 283 (`airspring=`, a single `property_file=`, `adjustable_preload_var=`, `preload_type=`, `symmetric=`, `error_variable=`). Impact: Truck suspension tests with ride-height option `rise_to_curb` never update the air spring property file/preload for `ac_truck_airspring`; the ride-height adjustment continues with the old preload.

**B2. `acar/src/template_builder/macros/mac_tem_leaf_cre.cmd:1220, 1225`: `hardpointeger=` instead of `hardpoint=`.**
`acar template_builder hardpoint modify` (`mac_tem_har_mod.cmd`, registered `macros_tem.cmd:292`) declares `$hardpoint`. Looks like a search/replace accident (`point` -> `pointeger`; 11 occurrences of `hardpointeger` in 4 files, all in this call, nothing else in the tree contains that string). Fix: `hardpoint=`. Impact: would leave the auxiliary front/rear contact hardpoints at 0,0,0 after leaf-spring creation, but the block (`if aux_flag==1 ... if create_aux==1`, line 1203-1204) is unreachable: `aux_flag` is 1 only when `aux_front_loc` is given (line 349), `create_aux` is 1 only when it is empty (line 341). The block should probably be `aux_flag==0`; confirm with the owner.

**B3. `viewflex/bld_gui/macros_car/mac_tem_afi_ext_scr.cmd:403,420,437`, `mac_tem_afi_imp_scr.cmd:404,421,438`, `mac_tem_afi_sol_scr.cmd:471,488,505`: same `hardpointeger=`.**
Fix: `hardpoint=`. Impact: ViewFlex (Car) "screate" of an extrusion / imported mesh / solid flexible body with attachment point `0` (ground) when the ground hardpoint `hp[lrs]_ATT_NODE_n` already exists: the hardpoint location update is rejected, the hardpoint keeps its old location, and the remaining flex-body creation continues.

**B4. `amech/src/amech_gui/toolkit/macros/mac_too_con_pla.cmd:201`: `active = no_opinion`.**
`amech template_builder control_system create` (`mac_tem_con_sys_cre.cmd:22`) declares `$active:t=list(on,off):d=on`. Fix: drop the line (default `on`) or use `on`/`off`. Impact: Convert Controls Plant (`amech toolkit convert_plant`, dialog `dbox_too_con_pla`) never creates the control system; the following `variable set ... STOO(...ues_...)` and signal-connect commands then most likely act on a missing object (inferred from reading, not run).

**B5. `amech/src/amech_gui/toolkit/macros/mac_too_get_act_sig.cmd:105`: `active=no_opinion`.**
`amech standard_interface control_system` (`mac_sta_con_sys.cmd:10`) declares `$active:t=list(on,off):d=on`. Fix: `active=on` (comment says "turn on activity"). Impact: `amech toolkit get actuator_signal` on an inactive control system does not switch it on; only the `amech_damper` example calls it in-tree.

**B6. `amech/src/amech_gui/toolkit/macros/mac_too_get_lib_fil.cmd:60`: `control_package=` for `amech toolkit copy library_file`.**
Macro `mac_too_cop_lib_fil.cmd` declares `from_control_package:t=list(EASY5,MATLAB,FMU,NOT_VALID)` (e.g. `mac_too_che_lib_pro_fil.cmd:305` uses that name). Fix: `from_control_package=`. Impact: `amech toolkit get library_file` fails to copy the ESL library to the working directory. Dead in practice: its only live caller is `get library_file_all`, which nothing calls.

**B7. `bearing_at/gui/udes/axialroller/mac_tem_axi_rpf_to_upd.cmd:71`: `length_of_roller=`.**
`bearing_at template_builder axial_roller_property write` (`mac_tem_axi_rpf_to_wri.cmd`) declares `$roller_length`. Fix: `roller_length=`. Impact: upgrading a v0 axial-roller property file to v1 (`axial_roller_property rpf upd`, called from the axial roller bearing dialog) never writes the v1 file.

**B8. `bearing_at/gui/view/macros/mac_tem_cre_crb_by_mac.cmd:103-104`, `mac_tem_cre_nrb_by_mac.cmd:95-96`: `inner_diameter=`, `outer_diameter=`.**
`bear_crb_geo` / `bear_nrb_geo` declare `$inside_diameter`, `$outside_diameter`; the dialogs (`dbox_tem_rol_pro.cmd:1354`, `dbox_tem_nee_pro.cmd:1214`) use those. Fix: rename. Impact: `cre_crb_by_mac` / `cre_nrb_by_mac` ("create by macro") cannot compute the bearing macro-geometry. No bearing_at caller in `source/` (`gear_at/python/.../importing_bearings.py` calls `aengine template_builder cre_nrb_by_mac`, a different prefix, not in the product schema). Check whether that Python path is dead too.

**B9. `bearing_at/gui/view/macros/mac_tem_cre_trb_by_mac.cmd:264-266`: `youngs_modulus=`, `poisson_ratio=`, `mass_density=`.**
`rad_trb_property write` (`mac_tem_tpf_to_wri.cmd:86-96`) takes per-part `youngs_modulus_roll/_cone/_cup`, `poissons_ratio_*`, `material_density_*`. `youngs_modulus` is an ambiguous prefix (live: rejected); the other two are not prefixes (`poisson_ratio` vs `poissons_ratio`). Fix: pass the nine per-part args. Impact: `cre_trb_by_mac` cannot write the TRB property file. No in-tree caller.

**B10. `gear_at/gui/view/macros/mac_gat_ele_opt_upd.cmd:63`: `option_file =` for `gear gear_at_element opt write_v2`.**
`mac_gat_ele_opt_wri_v2.cmd:23` declares `$base_name` (it builds `"$base_name_%03d_%02d_%02d.opt"`); `option_file` is the `opt read_v2` name. Other callers (`dbox_gear_at_cre_mesh.cmd:405`, `mac_gat_pre_fgf_by_mac.cmd:319`) use `base_name=`. Fix: `base_name=`, but the call passes a full property-file path where a base name is expected, so the owner should confirm. Impact: `gear gear_at_element opt upd` (OPT version upgrade) cannot rewrite the file. `opt upd` is only referenced from a commented-out dialog line.

**B11. `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:28-41, 66-79` (16 hits): wgp arguments sent to `gear gear_at_element hgp write_v1`.**
The file is `mac_gat_ki_to_wgp.cmd` (worm-gear KI import) with `wgp` search/replaced to `hgp`. `hgp write_v1` (`mac_gat_ele_hgp_wri_v1.cmd`) declares the hypoid set (`teeth_number, mean_normal_module, width, pitch_cone_angle, ...`), not `element_type, module, addendum_mod_coeff, profile_x/y/f, start_contact, end_contact` (those are `wgp write_v1`, `worm_cylindrical/preprocess/mac_gat_ele_wgp_wri_v1.cmd`). **Dead:** every `macro read ... mac_gat_ki_to_hgp` (`gear_at_hypoid/preprocess.cmd:15`, `update_udes.cmd:102`, `gear_at_cylindrical/update_udes.cmd:102`, `gear_at_leadscrew_t/preprocess.cmd:58`) is commented out, and nothing else references the macro. Suggested: delete the file. Impact: none at runtime today; would fail every time if re-enabled.

**B12. `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:20-45` (25 hits): macro calls itself with `gear_at_gforce create` arguments.**
Line 20 is `gear gear_at_mforce create &`. The only `gear_at_mforce` command is `create_by_macro`, which is this macro (`macros_view.cmd:447`; declares `f_name, f_gear1, f_gear2`), so Adams resolves the prefix `create` to it (live test) and then rejects `gear_force_name, ref_marker_g1, ...`. The arguments are a copy of `gear gear_at_gforce create` from `mac_gat_gfor_cre_by_mac.cmd:27`; the intended `mforce` command was never written. No caller of `create_by_macro` in `source/`. Suggested: remove the macro or finish it. Impact: none today (unreferenced); if called, it creates two floating markers, then fails, leaving the markers.

## 4. All hits

| # | file:line | code | command | offending | class | reach / evidence | bug |
|---|---|---|---|---|---|---|---|
| 1 | `acar/src/analysis/macros/mac_ana_ful_svs_rht.cmd:577` | E002 | `acar standard_interface airspring` | `spring` | 1 | live: Truck "rise to curb" ride-height | B1 |
| 2 | `acar/src/analysis/macros/mac_ana_ful_svs_rht.cmd:579` | E002 | `acar standard_interface airspring` | `property_file_index` | 1 | live: Truck "rise to curb" ride-height | B1 |
| 3 | `acar/src/analysis/macros/mac_ana_ful_svs_rht.cmd:580` | E002 | `acar standard_interface airspring` | `install_value` | 1 | live: Truck "rise to curb" ride-height | B1 |
| 4 | `acar/src/analysis/macros/mac_ana_ful_svs_rht.cmd:581` | E002 | `acar standard_interface airspring` | `install_method` | 1 | live: Truck "rise to curb" ride-height | B1 |
| 5 | `acar/src/analysis/macros/mac_ana_ful_svs_rht.cmd:583` | E002 | `acar standard_interface airspring` | `clean_prop_file_list` | 1 | live: Truck "rise to curb" ride-height | B1 |
| 6 | `acar/src/template_builder/macros/mac_tem_leaf_cre.cmd:1220` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 + dead | unreachable: `aux_flag==1 && create_aux==1` cannot both hold (lines 337-349) | B2 |
| 7 | `acar/src/template_builder/macros/mac_tem_leaf_cre.cmd:1225` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 + dead | unreachable: `aux_flag==1 && create_aux==1` cannot both hold (lines 337-349) | B2 |
| 8 | `amech/src/amech_gui/toolkit/macros/mac_too_con_pla.cmd:201` | E004 | `amech template_builder control_system create` | `active=no_opinion` | 1 | live: Convert Controls Plant dialog | B4 |
| 9 | `amech/src/amech_gui/toolkit/macros/mac_too_get_act_sig.cmd:105` | E004 | `amech standard_interface control_system` | `active=no_opinion` | 1 | reached only from the `amech_damper` example | B5 |
| 10 | `amech/src/amech_gui/toolkit/macros/mac_too_get_lib_fil.cmd:60` | E002 | `amech toolkit copy library_file` | `control_package` | 1 + dead | only caller chain is `get library_file_all`, which nothing calls | B6 |
| 11 | `bearing_at/gui/udes/axialroller/mac_tem_axi_rpf_to_upd.cmd:71` | E002 | `bearing_at template_builder axial_roller_property write` | `length_of_roller` | 1 | live: legacy v0 axial-roller property file upgrade | B7 |
| 12 | `bearing_at/gui/view/macros/mac_tem_cre_crb_by_mac.cmd:103` | E002 | `bearing_at template_builder bear_crb_geo` | `inner_diameter` | 1 + dead | no in-tree caller of `cre_crb_by_mac` / `cre_nrb_by_mac` (bearing_at) | B8 |
| 13 | `bearing_at/gui/view/macros/mac_tem_cre_crb_by_mac.cmd:104` | E002 | `bearing_at template_builder bear_crb_geo` | `outer_diameter` | 1 + dead | no in-tree caller of `cre_crb_by_mac` / `cre_nrb_by_mac` (bearing_at) | B8 |
| 14 | `bearing_at/gui/view/macros/mac_tem_cre_nrb_by_mac.cmd:95` | E002 | `bearing_at template_builder bear_nrb_geo` | `inner_diameter` | 1 + dead | no in-tree caller of `cre_crb_by_mac` / `cre_nrb_by_mac` (bearing_at) | B8 |
| 15 | `bearing_at/gui/view/macros/mac_tem_cre_nrb_by_mac.cmd:96` | E002 | `bearing_at template_builder bear_nrb_geo` | `outer_diameter` | 1 + dead | no in-tree caller of `cre_crb_by_mac` / `cre_nrb_by_mac` (bearing_at) | B8 |
| 16 | `bearing_at/gui/view/macros/mac_tem_cre_trb_by_mac.cmd:264` | E002 | `bearing_at template_builder rad_trb_property write` | `youngs_modulus` | 1 + dead | no in-tree caller of `cre_trb_by_mac` | B9 |
| 17 | `bearing_at/gui/view/macros/mac_tem_cre_trb_by_mac.cmd:265` | E002 | `bearing_at template_builder rad_trb_property write` | `poisson_ratio` | 1 + dead | no in-tree caller of `cre_trb_by_mac` | B9 |
| 18 | `bearing_at/gui/view/macros/mac_tem_cre_trb_by_mac.cmd:266` | E002 | `bearing_at template_builder rad_trb_property write` | `mass_density` | 1 + dead | no in-tree caller of `cre_trb_by_mac` | B9 |
| 19 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:28` | E002 | `gear gear_at_element hgp write_v1` | `element_type` | 3 | every `macro read` of this file is commented out | B11 |
| 20 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:30` | E002 | `gear gear_at_element hgp write_v1` | `module` | 3 | every `macro read` of this file is commented out | B11 |
| 21 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:35` | E002 | `gear gear_at_element hgp write_v1` | `addendum_mod_coeff` | 3 | every `macro read` of this file is commented out | B11 |
| 22 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:37` | E002 | `gear gear_at_element hgp write_v1` | `profile_x` | 3 | every `macro read` of this file is commented out | B11 |
| 23 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:38` | E002 | `gear gear_at_element hgp write_v1` | `profile_y` | 3 | every `macro read` of this file is commented out | B11 |
| 24 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:39` | E002 | `gear gear_at_element hgp write_v1` | `profile_f` | 3 | every `macro read` of this file is commented out | B11 |
| 25 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:40` | E002 | `gear gear_at_element hgp write_v1` | `start_contact` | 3 | every `macro read` of this file is commented out | B11 |
| 26 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:41` | E002 | `gear gear_at_element hgp write_v1` | `end_contact` | 3 | every `macro read` of this file is commented out | B11 |
| 27 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:66` | E002 | `gear gear_at_element hgp write_v1` | `element_type` | 3 | every `macro read` of this file is commented out | B11 |
| 28 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:68` | E002 | `gear gear_at_element hgp write_v1` | `module` | 3 | every `macro read` of this file is commented out | B11 |
| 29 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:73` | E002 | `gear gear_at_element hgp write_v1` | `addendum_mod_coeff` | 3 | every `macro read` of this file is commented out | B11 |
| 30 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:75` | E002 | `gear gear_at_element hgp write_v1` | `profile_x` | 3 | every `macro read` of this file is commented out | B11 |
| 31 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:76` | E002 | `gear gear_at_element hgp write_v1` | `profile_y` | 3 | every `macro read` of this file is commented out | B11 |
| 32 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:77` | E002 | `gear gear_at_element hgp write_v1` | `profile_f` | 3 | every `macro read` of this file is commented out | B11 |
| 33 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:78` | E002 | `gear gear_at_element hgp write_v1` | `start_contact` | 3 | every `macro read` of this file is commented out | B11 |
| 34 | `gear_at/gui/udes/gear_at_hypoid/preprocess/mac_gat_ki_to_hgp.cmd:79` | E002 | `gear gear_at_element hgp write_v1` | `end_contact` | 3 | every `macro read` of this file is commented out | B11 |
| 35 | `gear_at/gui/view/macros/mac_gat_ele_opt_upd.cmd:63` | E002 | `gear gear_at_element opt write_v2` | `option_file` | 1 + dead | `opt upd` referenced only in a commented-out dbox line | B10 |
| 36 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:21` | E002 | `gear gear_at_mforce create_by_macro` | `gear_force_name` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 37 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:22` | E002 | `gear gear_at_mforce create_by_macro` | `ref_marker_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 38 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:23` | E002 | `gear gear_at_mforce create_by_macro` | `ref_marker_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 39 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:24` | E002 | `gear gear_at_mforce create_by_macro` | `gcon_ref_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 40 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:25` | E002 | `gear gear_at_mforce create_by_macro` | `gcon_ref_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 41 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:26` | E002 | `gear gear_at_mforce create_by_macro` | `ref_flex_body_1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 42 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:27` | E002 | `gear gear_at_mforce create_by_macro` | `ref_flex_body_2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 43 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:28` | E002 | `gear gear_at_mforce create_by_macro` | `fgf_file_name_w1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 44 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:29` | E002 | `gear gear_at_mforce create_by_macro` | `fgf_file_name_w2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 45 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:30` | E002 | `gear gear_at_mforce create_by_macro` | `fl_marker_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 46 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:31` | E002 | `gear gear_at_mforce create_by_macro` | `fl_marker_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 47 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:32` | E002 | `gear gear_at_mforce create_by_macro` | `general_array_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 48 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:33` | E002 | `gear gear_at_mforce create_by_macro` | `general_array_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 49 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:34` | E002 | `gear gear_at_mforce create_by_macro` | `deviation_array_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 50 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:35` | E002 | `gear gear_at_mforce create_by_macro` | `deviation_array_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 51 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:36` | E002 | `gear gear_at_mforce create_by_macro` | `lead_left_array_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 52 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:37` | E002 | `gear gear_at_mforce create_by_macro` | `lead_left_array_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 53 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:38` | E002 | `gear gear_at_mforce create_by_macro` | `lead_right_array_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 54 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:39` | E002 | `gear gear_at_mforce create_by_macro` | `lead_right_array_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 55 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:40` | E002 | `gear gear_at_mforce create_by_macro` | `profile_left_array_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 56 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:41` | E002 | `gear gear_at_mforce create_by_macro` | `profile_left_array_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 57 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:42` | E002 | `gear gear_at_mforce create_by_macro` | `profile_right_array_g1` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 58 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:43` | E002 | `gear gear_at_mforce create_by_macro` | `profile_right_array_g2` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 59 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:44` | E002 | `gear gear_at_mforce create_by_macro` | `ramp_up_time` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 60 | `gear_at/gui/view/macros/mac_gat_mfor_cre_by_mac.cmd:45` | E002 | `gear gear_at_mforce create_by_macro` | `error_variable` | 1 + dead | no caller; macro calls itself via prefix | B12 |
| 61 | `viewflex/bld_gui/macros_car/mac_tem_afi_ext_scr.cmd:403` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 62 | `viewflex/bld_gui/macros_car/mac_tem_afi_ext_scr.cmd:420` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 63 | `viewflex/bld_gui/macros_car/mac_tem_afi_ext_scr.cmd:437` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 64 | `viewflex/bld_gui/macros_car/mac_tem_afi_imp_scr.cmd:404` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 65 | `viewflex/bld_gui/macros_car/mac_tem_afi_imp_scr.cmd:421` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 66 | `viewflex/bld_gui/macros_car/mac_tem_afi_imp_scr.cmd:438` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 67 | `viewflex/bld_gui/macros_car/mac_tem_afi_sol_scr.cmd:471` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 68 | `viewflex/bld_gui/macros_car/mac_tem_afi_sol_scr.cmd:488` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |
| 69 | `viewflex/bld_gui/macros_car/mac_tem_afi_sol_scr.cmd:505` | E002 | `acar template_builder hardpoint modify` | `hardpointeger` | 1 | live: ViewFlex extrusion/import/solid create, attachment point "0" whose hardpoint already exists | B3 |

## 5. Notes and limits

- Reach was decided by static search of `source/` (callers, `macro read` lines, `!`-commented lines). Python, `.tpl`, dialog-box string commands and `qa/` binaries were searched for the command names; dynamic command construction would not show up. Calling a macro from user scripts outside the tree is possible.
- The baseline E002 (59) and E004 (36) hits that exist with the core schema alone are out of scope.
- Adams version for the live test is 2026.1; the source tree is the 2026-11-30 checkout. The source was not run through a full product load (the products are not loadable in a bare batch session), so reach statements are from reading, not from execution.
- Raw data: `.probe_scratch/new_hits.json` (all 69 hits with source lines), `dump_new.py`; durable copy in `C:/Users/thornton/AppData/Local/adams-vscode-findings/adams-macro-arg-mismatches_2026-12-03/attempt2/`.
