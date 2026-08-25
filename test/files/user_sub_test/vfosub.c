/*
 * vfosub.c  --  VFORCE user subroutine for the extension "Debug in Adams
 *               Solver" test model (vfosub_test.adm).
 *
 * The model's VFORCE/1 is:
 *     I = 4, JFLOAT = 6, RM = 5, ROUTINE = subs::vfosub
 *
 * It reproduces the linear spring-damper that the model's FX/FY/FZ function
 * expressions describe:
 *     FX = -K*DX(4,5,5) - C*VX(4,5,5,5)
 *     FY = -K*DY(4,5,5) - C*VY(4,5,5,5)
 *     FZ = -K*DZ(4,5,5) - C*VZ(4,5,5,5)
 *
 * i.e. a force on the I marker that pulls it back toward the RM (reference)
 * marker with stiffness K and damping C, all resolved in the RM frame.
 *
 * Units (from the .adm): force = lbf, length = inch, time = second.
 *
 * Build (debug) with:
 *     mdi.bat cr-u y vfosub.c -n subs.dll ex
 * (cr-u y => compile WITH debug info so breakpoints resolve in the debugger.)
 */

#include "slv_c_utils.h"   /* struct sAdamsVforce, c_sysary, c_errmes, ... */

/* Forward declaration -- lets the compiler type-check against the SDK's
 * expected VFOSUB signature (adams_c_Vfosub typedef). */
adams_c_Vfosub Vfosub;

/* Spring/damper coefficients (match the model's function expression). */
#define K_STIFFNESS 4.3968133091   /* lbf / inch        */
#define C_DAMPING   1.0849279594   /* lbf / (inch/sec)  */

void Vfosub(const struct sAdamsVforce *vfo,
            double time,
            int dflag,
            int iflag,
            double *result)
{
    int    ipar[4];
    int    nstates;
    int    errflg;
    double tdisp[3];   /* translational displacement of I rel. RM, RM frame */
    double tvel[3];    /* translational velocity     of I rel. RM, RM frame */

    /* --------------------------------------------------------------------
     * iflag guard: skip evaluation-only passes where the solver does not
     * actually need force values (5, 7, 9). Still fall through for iflag
     * 1/3 so the SYSARY dependency mapping sees the same state calls.
     * ------------------------------------------------------------------ */
    if (iflag == 5 || iflag == 7 || iflag == 9)
    {
        result[0] = 0.0;
        result[1] = 0.0;
        result[2] = 0.0;
        return;
    }

    /* --------------------------------------------------------------------
     * TDISP( I, RM, RM ): translational displacement of the force marker
     * relative to the reference marker, expressed in the reference frame.
     * ipar = [ marker_i, marker_j, marker_k ], nsize = 3, nstates = 3.
     * ------------------------------------------------------------------ */
    ipar[0] = vfo->I;
    ipar[1] = vfo->RM;
    ipar[2] = vfo->RM;
    c_sysary("TDISP", ipar, 3, tdisp, &nstates, &errflg);
    c_errmes(errflg, "c_sysary TDISP failed in Vfosub", vfo->ID, "STOP");

    /* --------------------------------------------------------------------
     * TVEL( I, RM, RM, RM ): translational velocity of the force marker
     * relative to the reference marker, expressed in the reference frame.
     * ipar = [ marker_i, marker_j, marker_k, marker_l ], nsize = 4.
     * ------------------------------------------------------------------ */
    ipar[0] = vfo->I;
    ipar[1] = vfo->RM;
    ipar[2] = vfo->RM;
    ipar[3] = vfo->RM;
    c_sysary("TVEL", ipar, 4, tvel, &nstates, &errflg);
    c_errmes(errflg, "c_sysary TVEL failed in Vfosub", vfo->ID, "STOP");

    /* --------------------------------------------------------------------
     * Linear spring-damper force. A good spot to set a breakpoint when
     * verifying "Debug in Adams Solver": inspect tdisp[], tvel[], result[].
     * ------------------------------------------------------------------ */
    result[0] = -K_STIFFNESS * tdisp[0] - C_DAMPING * tvel[0];
    result[1] = -K_STIFFNESS * tdisp[1] - C_DAMPING * tvel[1];
    result[2] = -K_STIFFNESS * tdisp[2] - C_DAMPING * tvel[2];
}
