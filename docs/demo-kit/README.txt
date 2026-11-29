HFC DOCUMENT COLLECTION AGENT — DEMO KIT
========================================

Six loan applications, all reset to Pending. All images are watermarked
"SPECIMEN - DEMO ONLY" and hold made-up details.

PAN          Applicant        Loan                 Upload in this order
-----------  ---------------  -------------------  -------------------------------------------
ABCPV1234K   Rahul Verma      Two-Wheeler  95,000  ABCPV1234K_rahul-verma_aadhaar.png
                                                   ABCPV1234K_rahul-verma_rc-MH12AB1234.png
BKSPS6137M   Priya Sharma     Two-Wheeler 1,05,000 BKSPS6137M_priya-sharma_aadhaar.png
                                                   BKSPS6137M_priya-sharma_rc-MH12QW7713.png
CRDPM7356Q   Arjun Mehta      Used Car    4,20,000 CRDPM7356Q_arjun-mehta_aadhaar.png
                                                   CRDPM7356Q_arjun-mehta_rc-MH02DK5521.png
DLMPN2049H   Kavita Nair      Two-Wheeler   88,000 DLMPN2049H_kavita-nair_aadhaar.png
                                                   DLMPN2049H_kavita-nair_rc-UP32KL6604.png
EHTPS9163R   Imran Siddiqui   Two-Wheeler 1,38,000 EHTPS9163R_imran-siddiqui_aadhaar.png
                                                   EHTPS9163R_imran-siddiqui_rc-UP32HN2290.png
FNWPK5578B   Sneha Kulkarni   Used Car    3,65,000 FNWPK5578B_sneha-kulkarni_aadhaar.png
                                                   FNWPK5578B_sneha-kulkarni_rc-MH12TR3047.png

THE FLOW
  1. Give the agent the PAN          -> it finds the application, asks for Aadhaar
  2. Upload the _aadhaar.png         -> filed as "Aadhaar - <PAN>", asks for RC
  3. Upload the _rc-....png          -> vehicle details read and saved, checklist Complete

OPTIONAL MOMENT
  At step 3, upload WRONG-DOC_electricity-bill.png first. The agent rejects it
  as not a vehicle document. Then upload the real RC.

TRICKS
  - The PAN can be typed lower case or with spaces ("abcpv 1234k") — it is normalised.
  - Try an invalid PAN ("ABC123") to show the format check.

AFTER A RUN (an application is used up once its checklist is Complete)
  From the hero-fincorp-slack-bot folder:
      venv\Scripts\python.exe agentforce_demo_kit.py               (see what is ready)
      venv\Scripts\python.exe agentforce_demo_kit.py --reset       (reset all six)
      venv\Scripts\python.exe agentforce_demo_kit.py --reset BKSPS6137M   (reset one)
